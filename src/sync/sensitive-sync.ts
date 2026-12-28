/**
 * The sensitive-path guard, applied to sync.
 *
 * `download --recursive` refuses to create `.ssh/authorized_keys`, a shell rc
 * file or `.vscode/tasks.json` unless told to (see ./sensitive-path.ts). The
 * sync engine wrote the same names without asking: anyone who can add a file
 * to the synced folder could place one in a collaborator's sync root, and
 * `sync watch` delivered it with no command run on the other side.
 *
 * Every action that writes a local path from the server is covered: new and
 * updated downloads, the pull half of a keep-both conflict, and a local move
 * that follows a server rename. Only that direction is refused. A sensitive
 * file that is already here keeps uploading its newer local changes, so a pair
 * that has synced dotfiles for months keeps backing them up, and it moves
 * along when the folder around it is renamed on the server (see
 * ./sensitive-renames.ts). The pair stops
 * accepting the server's version of it until it opts in: `dosya sync add
 * --allow-sensitive` for a new pair, `dosya sync allow-sensitive <pair-id>`
 * for an existing one. Opting in drops the recorded refusals, so the files
 * refused so far are pulled on the next cycle.
 *
 * A refused server version is not replaced by accident either: a local file
 * that is older, that was only saved again without a change (see
 * ./sensitive-edits.ts), or that was never in sync on this computer (a plugin
 * somebody installed by hand, with its default settings), is held back and
 * named.
 *
 * A path is reported as a failure once. It is then remembered and listed as
 * skipped, not failed, on later cycles, also when the server gets another
 * version of it, so one refused file does not fail every run of a healthy pair.
 */
import { readdirSync, realpathSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { nowUnix } from "@dosya-dev/shared";
import { accountHomes } from "../config";
import { bareRepoMarkers, bareRepoReason, foldName, movesWithItsFolder, sensitiveDownloadPathReason, sensitiveRootReason, sensitiveStraddleReason, type BareRepoMarker } from "./sensitive-path";
import { realRelPath } from "./safe-path";
import type { SyncFailure } from "./executor";
import type { LocalEdit } from "./sensitive-edits";
import type { FolderMoves } from "./sensitive-renames";
import type { RemoteFile, SensitiveRefusal, SyncAction, SyncFileRecord, SyncMode } from "./types";

type MoveLocal = Extract<SyncAction, { kind: "move-local" }>;

/** A write the guard left out of this cycle. */
export interface SensitiveSkip {
    path: string;
    reason: string;
    remoteId: string;
    /**
     * Only the server-to-local half was skipped: the action was a keep-both
     * conflict, and the local edit uploads as a new version instead (see
     * gateSensitiveWrites). The engine must then not treat the file as
     * untouched this cycle.
     */
    uploadInstead?: true;
    /** The local file was not uploaded either, so the two sides stay different. */
    uploadHeld?: true;
    /** There is an edit here that was not uploaded, and the server's version replaces it once the pair allows the path. */
    localEdit?: true;
    /**
     * A new server file that is not downloaded because of this: the local file
     * that has its name was to move away, and stays (see dropBlockedDownloads).
     */
    blocks?: string;
    /** Not reported before: this run lists it as a failure (see firstTimeFailures). */
    first?: true;
}

/**
 * Why writing `relPath` under `root` is sensitive, or null. The root and the
 * path are judged alone and together: a root of `<repo>/.github` makes a plain
 * `workflows/ci.yml` a live workflow. The name as the server spelled it is
 * checked first, then the path it really resolves to on disk (see
 * realRelPath), so an alias the filesystem accepts for an existing sensitive
 * directory (an 8.3 short name, a folded or decomposed spelling) is matched by
 * the directory's real name.
 */
export function sensitiveSyncPathReason(root: string, relPath: string): string | null {
    const judge = nameJudge(root);
    const spelled = judge(relPath);
    if (spelled) return spelled;
    const real = realRelPath(root, relPath);
    const byReal = real === null || real === "" ? null : judge(real);
    if (byReal) return byReal;
    return bareRepoWriteReason(root, relPath) ?? (real !== null && real !== "" && real !== relPath ? bareRepoWriteReason(root, real) : null);
}

/**
 * Why writing `relPath` under `root` would complete, extend or change a bare
 * Git repository layout, or null. Judged against the disk: the markers a
 * folder holds already count, so the parts can arrive in different runs or in
 * any order and the completing write is still the one refused (see
 * bareRepoMarkers in ./sensitive-path.ts). A folder that holds all three on
 * disk takes no server write at all, so a config with a core.fsmonitor
 * command cannot be planted beside markers that are already there. A dry run
 * judges names alone and does not see these; the executor's own check does.
 * Mirrored by the desktop app (sensitive-root.ts).
 */
export function bareRepoWriteReason(root: string, relPath: string, opts: { directory?: boolean } = {}): string | null {
    const adds = bareRepoMarkers(relPath, opts);
    const names = relPath.split(/[\\/]+/).filter(s => s.length > 0);
    for (let i = 0; i < names.length; i++) {
        const folder = names.slice(0, i).join("/");
        const markers = diskBareMarkers(join(root, ...names.slice(0, i)));
        for (const a of adds) if (a.folder === folder) markers.add(a.marker);
        if (markers.size === 3) return bareRepoReason(folder);
    }
    return null;
}

/** The bare-layout markers `dir` holds on disk. An empty refs/ still counts: Git only asks that it exists. */
function diskBareMarkers(dir: string): Set<BareRepoMarker> {
    const found = new Set<BareRepoMarker>();
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return found;
    }
    for (const e of entries) {
        const name = foldName(e.name);
        if (name === "head" && !e.isDirectory()) found.add("HEAD");
        else if (name === "objects" && e.isDirectory()) found.add("objects");
        else if (name === "refs" && e.isDirectory()) found.add("refs");
    }
    return found;
}

/**
 * Why following a server rename of `fromPath` to `toPath` is refused by the
 * two paths alone, or null. Whether it was the folder around the file that
 * moved is decided with the plan (see gateSensitiveWrites).
 */
export function sensitiveMoveReason(root: string, fromPath: string, toPath: string): string | null {
    const why = sensitiveSyncPathReason(root, toPath);
    return why && folderMoveJudge(root)(fromPath, toPath) ? null : why;
}

/** See movesWithItsFolder. Judged by the name the server gave and by the path it resolves to on disk. */
export function folderMoveJudge(root: string): (fromPath: string, toPath: string) => boolean {
    const roots = rootSpellings(root);
    let homes: string[] | undefined;
    return (fromPath, toPath) => {
        const real = realRelPath(root, toPath);
        if (real === null) return false;
        const at = homes ??= [homedir(), ...accountHomes()].flatMap(rootSpellings);
        return [toPath, real].every(to => roots.every(r => movesWithItsFolder(r, fromPath, to, at)));
    };
}

/**
 * Judges paths under `root` by name alone. The root is looked up on disk once,
 * so a dry run can ask about every planned file.
 */
export function nameJudge(root: string): (relPath: string) => string | null {
    const roots = rootSpellings(root);
    const rooted = firstReason(roots, sensitiveRootReason);
    return relPath => rooted
        ?? sensitiveDownloadPathReason(relPath)
        ?? firstReason(roots, r => sensitiveStraddleReason(r, relPath));
}

/**
 * Why `root` itself is a sensitive place (see sensitiveRootReason), judged by
 * the path as given and by its real path, so a symlink to ~/.ssh counts too.
 */
export function sensitiveRootLocation(root: string): string | null {
    return firstReason(rootSpellings(root), sensitiveRootReason);
}

/** `root` as given and, when that is a link or another spelling, as it is on disk. */
function rootSpellings(root: string): string[] {
    const abs = resolve(root);
    try {
        const real = realpathSync.native(abs);
        return real === abs ? [abs] : [abs, real];
    } catch {
        return [abs];
    }
}

function firstReason(roots: string[], judge: (root: string) => string | null): string | null {
    for (const root of roots) {
        const why = judge(root);
        if (why) return why;
    }
    return null;
}

/**
 * The local paths an action writes from the server, with the remote file it
 * is for; null for an action that writes nothing locally (uploads, deletes).
 * A download planned for a renamed file is written at its old path and then
 * moved, so both paths count.
 */
export function sensitiveWriteTargets(a: SyncAction): { remoteId: string; paths: string[] } | null {
    switch (a.kind) {
        case "download-new":
        case "download-update":
            return { remoteId: a.remoteId, paths: a.localPath === a.relPath ? [a.relPath] : [a.relPath, a.localPath] };
        case "conflict":
            return { remoteId: a.remoteId, paths: [a.relPath] };
        case "move-local":
            return { remoteId: a.remoteId, paths: [a.toPath] };
        default:
            return null;
    }
}

/** The command that lets a pair write sensitive paths; named in every message so the user knows what to run. */
export function allowSensitiveCommand(pairId: string): string {
    return `dosya sync allow-sensitive ${pairId}`;
}

/** The one failure line a refused write gets. */
export function sensitiveRefusalMessage(path: string, reason: string, pairId: string): string {
    return `refused: ${path} was not written because ${reason}. `
        + `Sync does not write such paths from the server unless the pair allows it: exclude the path, `
        + `or run '${allowSensitiveCommand(pairId)}' to sync them. `
        + `Reported once; later runs list it as skipped.`;
}

/** The failure lines for what this run is the first to leave out. A file held back is pending, not broken. */
export function firstTimeFailures(skipped: SensitiveSkip[], pairId: string): SyncFailure[] {
    return skipped.filter(s => s.first).map((s): SyncFailure => s.uploadHeld
        ? {
            action: `upload ${s.path}`, path: s.path, pending: true,
            error: `not uploaded: this file differs from the version on the server, which was not written here because ${s.reason}. `
                + `Both stay as they are. Run '${allowSensitiveCommand(pairId)}' to get the server's version and keep both, or exclude the path. `
                + `Reported once; later runs list it as skipped.`,
        }
        : { action: `download ${s.path}`, path: s.path, error: sensitiveRefusalMessage(s.path, s.reason, pairId) });
}

/** Whether a local edit is certainly later than the server's version. The server counts in seconds. */
function isNewer(localMtimeMs: number, remoteUpdatedAt: number): boolean {
    return remoteUpdatedAt > 0 && Math.floor(localMtimeMs / 1000) > remoteUpdatedAt;
}

export interface SensitiveGateOptions {
    allow: boolean;
    dryRun: boolean;
    /** The pair's local folder. */
    root?: string;
    /** Only a two-way pair holds uploads back: for a push pair this computer is the source. */
    mode?: SyncMode;
    /** The last-synced records, by remoteId: what was in sync on this computer before. */
    records?: Record<string, SyncFileRecord>;
    /** Which files only go along with their folder. Without it none does. */
    moves?: Pick<FolderMoves, "mayFollow">;
    /** What is known about local files whose server version changed too, by remoteId. Without it none counts as edited. */
    edits?: Map<string, LocalEdit>;
}

/**
 * Leave out the writes that would only repeat a reported refusal, and the
 * uploads that would replace a refused version nobody here has seen.
 *
 * - the pair allows sensitive paths: everything goes through, records dropped;
 * - the path was reported before, for any version: the action is skipped and
 *   the record kept;
 * - a dry run: every write to a sensitive name under `root` is skipped and
 *   listed, since nothing will run the executor's own check;
 * - otherwise the action goes through, and the executor refuses and reports
 *   it (see applyActions), which is what creates the record.
 *
 * Only content is refused. A file that moves along with its folder moves, also
 * when a new version came with the rename. A move into another folder is
 * refused like new content (see ./sensitive-renames.ts). The local edit of a
 * keep-both conflict goes up when it is an edit and the later one, and the
 * refused version stays in the file's history.
 */
export function gateSensitiveWrites(
    actions: SyncAction[],
    prev: Record<string, SensitiveRefusal>,
    remote: Map<string, RemoteFile>,
    opts: SensitiveGateOptions,
): { actions: SyncAction[]; skipped: SensitiveSkip[]; carried: Record<string, SensitiveRefusal> } {
    const { root, dryRun } = opts;
    const twoWay = (opts.mode ?? "two-way") === "two-way";
    // A record with two different sizes never described one file on both
    // sides: an older version made it for two files nobody had compared. Unless
    // the checksums were compared since (sizesMayDiffer).
    const synced = Object.values(opts.records ?? {}).filter(rec => rec.localSize === rec.remoteSize || rec.sizesMayDiffer);
    const syncedIds = new Set(synced.map(rec => rec.remoteId));
    const syncedPaths = new Set(synced.map(rec => rec.localPath));
    /** In sync here before, as this server file or as one it replaced at the same path. */
    const syncedHere = (remoteId: string, localPath: string): boolean => syncedIds.has(remoteId) || syncedPaths.has(localPath);
    const along = (from: string, to: RemoteFile) => opts.moves?.mayFollow(from, to) === true;
    const byPath = new Map(Object.values(prev).map(rec => [rec.path, rec]));
    /** The refusal one of `paths` was reported with. A file takes it along when its folder moves. */
    const reported = (r: RemoteFile, paths: string[]): SensitiveRefusal | undefined => {
        const own = prev[r.id];
        if (own && (paths.includes(own.path) || along(own.path, r))) return own;
        return paths.map(p => byPath.get(p)).find(rec => rec !== undefined);
    };

    const kept: SyncAction[] = [];
    const skipped: SensitiveSkip[] = [];
    const carried: Record<string, SensitiveRefusal> = {};

    if (opts.allow) {
        // A local file held back so far meets the server's version now. Neither
        // was ever compared with the other here, so both are kept. The record
        // stays until that is done.
        for (const a of actions) {
            const r = twoWay && (a.kind === "upload-update" || a.kind === "download-update") && a.remoteId ? remote.get(a.remoteId) : undefined;
            const rec = r && reported(r, [r.relPath]);
            if (!r || !rec || syncedHere(r.id, r.relPath)) { kept.push(a); continue; }
            kept.push({ kind: "conflict", relPath: r.relPath, remoteId: r.id, localMtimeMs: 0, remoteUpdatedAt: r.updatedAt, remoteSize: r.size });
            carried[r.id] = { ...rec, settled: true };
        }
        return { actions: kept, skipped, carried };
    }

    const judge = root === undefined ? sensitiveDownloadPathReason
        : dryRun ? nameJudge(root)
        : (path: string) => sensitiveSyncPathReason(root, path);
    const skip = (r: RemoteFile, path: string, reason: string, rec: SensitiveRefusal | undefined, how: Pick<SensitiveSkip, "uploadInstead" | "uploadHeld"> = {}) => {
        const first = !dryRun && (how.uploadHeld ? !rec?.uploadHeld : !rec);
        const edit = opts.edits?.get(r.id);
        const local = how.uploadInstead ? undefined : edit?.local;
        skipped.push({
            path, reason, remoteId: r.id, ...how, ...(first ? { first: true as const } : {}),
            ...(local && !how.uploadHeld ? { localEdit: true as const } : {}),
        });
        carried[r.id] = {
            path, reason: rec?.reason ?? reason, remoteUpdatedAt: r.updatedAt, remoteSize: r.size, remoteVersion: r.version,
            refusedAt: rec?.refusedAt ?? nowUnix(), ...(how.uploadHeld || rec?.uploadHeld ? { uploadHeld: true as const } : {}),
            ...(local ? { local } : {}),
        };
    };
    /** The move that goes with an action's content: planned beside it, or part of a conflict on a renamed file. */
    const plannedMoves = new Map(actions.flatMap(a => (a.kind === "move-local" ? [[a.remoteId, a] as const] : [])));
    const moveOf = (a: SyncAction): MoveLocal | undefined => {
        if (a.kind === "download-update") return plannedMoves.get(a.remoteId);
        if (a.kind !== "conflict" || a.localPath === undefined || a.localPath === a.relPath) return undefined;
        return { kind: "move-local", fromPath: a.localPath, toPath: a.relPath, remoteId: a.remoteId };
    };
    const moveDecided = new Set<string>();
    // A file held back here has no record, so the plan reads a rename of its
    // server file as a new file there and another one here. They stay a pair.
    const uploads = new Set(actions.flatMap(a => (a.kind === "upload-new" ? [a.localPath] : [])));
    const heldMoves = new Map<string, MoveLocal>();
    for (const a of actions) {
        if (a.kind !== "download-new") continue;
        const [rec, c] = [prev[a.remoteId], remote.get(a.remoteId)];
        if (!c || !rec?.uploadHeld || !uploads.has(rec.path) || !along(rec.path, c)) continue;
        heldMoves.set(a.remoteId, { kind: "move-local", fromPath: rec.path, toPath: a.relPath, remoteId: a.remoteId });
        uploads.delete(rec.path);
    }

    for (const a of actions) {
        if (a.kind === "upload-new" && !uploads.has(a.localPath)) continue;
        if (a.kind === "upload-update") {
            const r = twoWay && a.remoteId ? remote.get(a.remoteId) : undefined;
            const edit = r && opts.edits?.get(r.id);
            const rec = r && reported(r, [a.relPath]);
            // Not an edit, or one that is older than the server's version. Or
            // the file was never in sync here.
            const stays = edit ? edit.kind !== "edited" : rec !== undefined && r !== undefined && !syncedHere(r.id, a.localPath);
            const why = stays ? judge(a.relPath) : null;
            if (r && why) skip(r, a.relPath, why, rec, edit?.kind === "saved-again" ? {} : { uploadHeld: true });
            else kept.push(a);
            continue;
        }
        if (a.kind === "move-local") {
            if (moveDecided.has(a.remoteId)) continue;
            moveDecided.add(a.remoteId);
        }

        const t = sensitiveWriteTargets(a);
        const r = t ? remote.get(t.remoteId) : undefined;
        if (!t || !r) { kept.push(a); continue; }
        const rec = reported(r, t.paths);
        const heldMove = a.kind === "download-new" ? heldMoves.get(r.id) : undefined;
        const move = heldMove ?? moveOf(a);
        // The server's version would go over a file that was never in sync
        // here. Both stay, as they do when the file here is the later one.
        const held = heldMove !== undefined || (twoWay && a.kind === "download-update" && !syncedHere(r.id, a.localPath));
        const forExecutor = !rec && !dryRun && a.kind !== "conflict" && !held;
        if (forExecutor && !move && a.kind !== "move-local") { kept.push(a); continue; }

        const path = t.paths.find(p => judge(p) !== null);
        const reason = path === undefined ? null : judge(path);
        if (path === undefined || reason === null) { kept.push(a); continue; }
        if (a.kind === "move-local") {
            // The executor refuses by the paths alone, and reports it. That
            // another folder is around the file now, only the plan can tell.
            const toExecutor = forExecutor && root !== undefined && sensitiveMoveReason(root, a.fromPath, a.toPath) !== null;
            if (toExecutor || along(a.fromPath, r)) kept.push(a);
            else skip(r, path, reason, rec);
            continue;
        }
        const follows = move !== undefined && (judge(move.toPath) === null || along(move.fromPath, r));
        if (forExecutor && !follows) { kept.push(a); continue; }

        if (a.kind !== "conflict" || !twoWay) {
            skip(r, path, reason, rec, held ? { uploadHeld: true } : {});
        } else {
            const from = a.localPath ?? a.relPath;
            const edit = opts.edits?.get(r.id);
            if (edit?.kind === "saved-again") {
                skip(r, path, reason, rec);
            } else if (syncedHere(r.id, from) && edit?.kind === "edited" && isNewer(a.localMtimeMs, r.updatedAt)) {
                skip(r, path, reason, rec, { uploadInstead: true });
                kept.push({ kind: "upload-update", relPath: a.relPath, localPath: from, folderId: null, remoteId: r.id });
            } else {
                // Unless the rename is refused as well: then no file is at the path.
                skip(r, path, reason, rec, move && !follows ? {} : { uploadHeld: true });
            }
        }
        if (move && !moveDecided.has(r.id)) {
            moveDecided.add(r.id);
            if (follows) kept.push(move);
        }
    }

    // Kept while the server file stays where it was refused, also when nothing
    // is refused right now: its next version is not a new event.
    for (const [id, rec] of Object.entries(prev)) {
        const r = remote.get(id);
        if (!r || carried[id]) continue;
        const { local: _sent, ...rest } = rec;
        if (r.relPath === rec.path || along(rec.path, r)) carried[id] = { ...rest, path: r.relPath, settled: true };
    }
    return { actions: kept, skipped, carried };
}

/**
 * Leave out the downloads that wait for a move this gate took out of the plan:
 * no later run makes it either. The skipped path names them.
 */
export function dropBlockedDownloads(
    actions: SyncAction[],
    skipped: SensitiveSkip[],
    records: Record<string, SyncFileRecord>,
): { actions: SyncAction[]; skipped: SensitiveSkip[] } {
    if (skipped.length === 0 || !actions.some(a => a.kind === "download-new" && a.afterMoves)) return { actions, skipped };
    const freed = new Set(actions.flatMap(a => (a.kind === "move-local" ? [a.fromPath] : a.kind === "conflict" && a.localPath ? [a.localPath] : [])));
    const staying = new Map(skipped.flatMap(s => (records[s.remoteId] ? [[records[s.remoteId].localPath, s] as const] : [])));
    const blocked = new Map<SensitiveSkip, string>();
    const kept = actions.filter(a => {
        if (a.kind !== "download-new" || !a.afterMoves || freed.has(a.localPath)) return true;
        const s = staying.get(a.localPath);
        if (s) blocked.set(s, a.localPath);
        return !s;
    });
    return { actions: kept, skipped: skipped.map(s => (blocked.has(s) ? { ...s, blocks: blocked.get(s) } : s)) };
}

/** One line for a run's summary, or null when nothing was skipped. */
export function describeSkippedSensitive(skipped: SensitiveSkip[], pairId: string): string | null {
    if (skipped.length === 0) return null;
    const list = (held: boolean) => {
        const paths = [...new Set(skipped.filter(s => (s.uploadHeld === true) === held).map(s => s.path))];
        return { count: paths.length, shown: paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "") };
    };
    const refused = list(false);
    const held = list(true);
    const them = refused.count + held.count === 1 ? "it" : "them";
    const edited = [...new Set(skipped.filter(s => s.localEdit).map(s => s.path))];
    const blocked = skipped.filter(s => s.blocks !== undefined);
    return [
        refused.count > 0 && `skipped ${refused.count} sensitive path${refused.count === 1 ? "" : "s"} from the server (can run code or grant access): ${refused.shown}.`,
        held.count > 0 && `${held.count} local file${held.count === 1 ? " was" : "s were"} not uploaded, different from the version on the server, which was not written here: ${held.shown}.`,
        edited.length > 0 && `Your edit here was not uploaded: ${edited.slice(0, 5).join(", ")}${edited.length > 5 ? ` (+${edited.length - 5} more)` : ""}. `
            + `The version on the server is newer: with last-write-wins the server's version replaces it once you allow these files.`,
        blocked.length > 0 && `Not downloaded either, because the file here still has the name: `
            + `${blocked.slice(0, 5).map(s => `${s.blocks} (that file is ${s.path} on dosya now)`).join(", ")}${blocked.length > 5 ? ` (+${blocked.length - 5} more)` : ""}.`,
        `Exclude ${them}, or run '${allowSensitiveCommand(pairId)}' to sync ${them}.`,
    ].filter(Boolean).join(" ");
}
