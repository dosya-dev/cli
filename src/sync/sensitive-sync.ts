/**
 * The sensitive-path guard, applied to sync.
 *
 * `download --recursive` refuses to create `.ssh/authorized_keys`, a shell rc
 * file or `.vscode/tasks.json` unless told to (see ./sensitive-path.ts). The
 * sync engine wrote the same names without asking: anyone who can add a file
 * to the synced folder could place one in a collaborator's sync root, and
 * `sync watch` delivered it with no command run on the other side (bounty
 * reports 2026-12-10 and 2026-12-12).
 *
 * Every action that writes a local path from the server is covered: new and
 * updated downloads, the pull half of a keep-both conflict, and a local move
 * that follows a server rename. Only that direction is refused. A sensitive
 * file that is already here keeps uploading its local changes, so a pair that
 * has synced dotfiles for months keeps backing them up; it stops accepting
 * the server's version of them until the pair opts in: `dosya sync add
 * --allow-sensitive` for a new pair, `dosya sync allow-sensitive <pair-id>`
 * for an existing one. Opting in drops the recorded refusals, so the files
 * refused so far are pulled on the next cycle.
 *
 * A refusal is reported as a failure once. It is then remembered against the
 * server file's identity and listed as skipped, not failed, on later cycles,
 * so one refused file does not fail every run of an otherwise healthy pair.
 * A new version or a new name on the server is a new event and is reported
 * again.
 */
import { realpathSync } from "fs";
import { resolve } from "path";
import { sensitiveDownloadPathReason, sensitiveRootReason } from "./sensitive-path";
import { realRelPath } from "./safe-path";
import type { RemoteFile, SensitiveRefusal, SyncAction } from "./types";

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
}

/**
 * Why writing `relPath` under `root` is sensitive, or null. The name as the
 * server spelled it is checked first, then the path it really resolves to on
 * disk (see realRelPath), so an alias the filesystem accepts for an existing
 * sensitive directory (an 8.3 short name, a folded or decomposed spelling) is
 * matched by the directory's real name.
 */
export function sensitiveSyncPathReason(root: string, relPath: string): string | null {
    const rooted = sensitiveRootLocation(root);
    if (rooted) return rooted;
    const spelled = sensitiveDownloadPathReason(relPath);
    if (spelled) return spelled;
    const real = realRelPath(root, relPath);
    return real === null || real === "" ? null : sensitiveDownloadPathReason(real);
}

/**
 * Why `root` itself is a sensitive place (see sensitiveRootReason), judged by
 * the path as given and by its real path, so a symlink to ~/.ssh counts too.
 */
export function sensitiveRootLocation(root: string): string | null {
    const abs = resolve(root);
    const given = sensitiveRootReason(abs);
    if (given) return given;
    let real: string;
    try { real = realpathSync.native(abs); } catch { return null; }
    return real === abs ? null : sensitiveRootReason(real);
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
        + `Reported once; it is skipped until the server copy changes.`;
}

function sameRemote(rec: SensitiveRefusal, r: RemoteFile): boolean {
    return rec.remoteUpdatedAt === r.updatedAt && rec.remoteSize === r.size && rec.remoteVersion === r.version;
}

/**
 * Leave out the writes that would only repeat a recorded refusal.
 *
 * - the pair allows sensitive paths: everything goes through, records dropped;
 * - a record exists for this server file, at this path, unchanged since: the
 *   action is skipped and the record kept;
 * - a dry run: every write to a sensitive name is skipped and listed, since
 *   nothing will run the executor's own check;
 * - otherwise the action goes through, and the executor refuses and reports
 *   it (see applyActions), which is what creates the record.
 *
 * Records for anything no longer planned (the server file is gone, renamed
 * or excluded) are not carried.
 */
export function gateSensitiveWrites(
    actions: SyncAction[],
    prev: Record<string, SensitiveRefusal>,
    remote: Map<string, RemoteFile>,
    opts: { allow: boolean; dryRun: boolean },
): { actions: SyncAction[]; skipped: SensitiveSkip[]; carried: Record<string, SensitiveRefusal> } {
    if (opts.allow) return { actions, skipped: [], carried: {} };

    const kept: SyncAction[] = [];
    const skipped: SensitiveSkip[] = [];
    const carried: Record<string, SensitiveRefusal> = {};
    for (const a of actions) {
        const t = sensitiveWriteTargets(a);
        if (!t) { kept.push(a); continue; }

        const rec = prev[t.remoteId];
        const r = remote.get(t.remoteId);
        if (rec && r && t.paths.includes(rec.path) && sameRemote(rec, r)) {
            carried[t.remoteId] = rec;
            // A keep-both conflict is two halves: keep the local edit, pull
            // the server's version. Only the pull is refused. Skipping the
            // whole action dropped the local edit too, run after run, with
            // exit 0, while 'sync add --help' promises local changes to these
            // paths upload either way. The edit goes up as a new version; the
            // refused server version stays in the file's version history.
            if (a.kind === "conflict") {
                skipped.push({ path: rec.path, reason: rec.reason, remoteId: t.remoteId, uploadInstead: true });
                kept.push({ kind: "upload-update", relPath: a.relPath, localPath: a.localPath ?? a.relPath, folderId: null, remoteId: a.remoteId });
                continue;
            }
            skipped.push({ path: rec.path, reason: rec.reason, remoteId: t.remoteId });
            continue;
        }
        if (opts.dryRun) {
            let hit: SensitiveSkip | null = null;
            for (const path of t.paths) {
                const reason = sensitiveDownloadPathReason(path);
                if (reason) { hit = { path, reason, remoteId: t.remoteId }; break; }
            }
            if (hit) { skipped.push(hit); continue; }
        }
        kept.push(a);
    }
    return { actions: kept, skipped, carried };
}

/** One line for a run's summary, or null when nothing was skipped. */
export function describeSkippedSensitive(skipped: SensitiveSkip[], pairId: string): string | null {
    if (skipped.length === 0) return null;
    const paths = [...new Set(skipped.map(s => s.path))];
    const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "");
    return `skipped ${paths.length} sensitive path${paths.length === 1 ? "" : "s"} from the server (can run code or grant access): ${shown}. `
        + `Exclude ${paths.length === 1 ? "it" : "them"}, or run '${allowSensitiveCommand(pairId)}' to sync ${paths.length === 1 ? "it" : "them"}.`;
}
