import { stat } from "fs/promises";
import { nowUnix } from "@dosya-dev/shared";
import { DosyaClient } from "../client";
import { pairExcludes, foldForMatch, probeCaseInsensitive, CASE_INSENSITIVE_FS } from "./config";
import { sha256File } from "./hash";
import { loadState, saveState } from "./state";
import { join } from "path";
import { scanLocal, makeUnseenCheck, deeperThanScan, MAX_DEPTH, type ScanResult, type SkippedPath } from "./scan";
import { SyncRemote, buildRemotePaths } from "./remote";
import { reconcilePlan, type HoldReason, type ReconcilePlan, type ReconcileNotice } from "./reconcile";
import { applyActions, type SyncFailure, type SyncResults } from "./executor";
import { recordPermanentFailures, suppressPermanentFailures } from "./permanent";
import { gateSensitiveWrites, type SensitiveSkip } from "./sensitive-sync";
import { debug } from "../output";
import type { SyncPair, SyncPairState, SyncFileRecord, RemoteFile, SyncAction, SyncProgressFn, PermanentFailure, SensitiveRefusal } from "./types";

/**
 * Keep the records of deletions the safety valve held back. Neither state
 * builder can rebuild them - a held delete-local has no remote file and a held
 * delete-remote has no local one - and a dropped record turns the survivor
 * into an untracked file that the next run copies back to the side it was
 * deleted from. Carried forward, the same deletion is planned (and held, or
 * applied once confirmed) again. See ReconcilePlan.heldBack.
 */
function carryHeldBack(files: Record<string, SyncFileRecord>, prev: SyncPairState, held: ReconcilePlan["heldBack"]): void {
    for (const a of held) {
        const old = prev.files[a.remoteId];
        if (old && !files[a.remoteId]) files[a.remoteId] = old;
    }
}

/**
 * Put back the previous record (or the absence of one) for files whose write
 * from the server was refused or skipped as sensitive. A state rebuilt from
 * "what both sides look like now" would otherwise record the server's new
 * version as synced over a local file that was never updated, and the next
 * local edit would upload over it as if it had been seen.
 */
function restoreRefused(files: Record<string, SyncFileRecord>, prev: SyncPairState, remoteIds: Iterable<string>): void {
    for (const id of remoteIds) {
        const old = prev.files[id];
        if (old) files[id] = old;
        else delete files[id];
    }
}

/**
 * Whether the local file at `localPath` may be recorded as server file `id`.
 *
 * A file the server renamed or moved is paired with the local file at its new
 * path only when that is its own file: it was moved there this cycle (the
 * caller checks that first), the record already pointed there, or the engine
 * found the same bytes there (`adoptRenamed`). Recording whatever sat at the
 * new path made an unrelated local file "tracked": the next server change
 * overwrote it with no conflicted copy, a server delete removed it, and a
 * local edit uploaded it as a new version of the renamed file.
 */
function mayAdopt(id: string, localPath: string, prev: SyncPairState | undefined, adoptRenamed: Set<string>): boolean {
    const old = prev?.files[id];
    return !old || old.localPath === localPath || adoptRenamed.has(id);
}

/**
 * Rebuild the "last synced" snapshot from the post-cycle local + remote state:
 * every file present on both sides at the same path becomes a record. Anything
 * that failed to transfer is absent from one side and simply retried next cycle.
 */
function buildState(
    pairId: string,
    scan: ScanResult,
    remoteById: Map<string, RemoteFile>,
    permanentFailures: Record<string, PermanentFailure>,
    keepLocalPath: Map<string, string> = new Map(),
    prev?: SyncPairState,
    adoptRenamed: Set<string> = new Set(),
): SyncPairState {
    const files: Record<string, SyncFileRecord> = {};
    const now = nowUnix();
    for (const r of remoteById.values()) {
        const localPath = keepLocalPath.get(r.id) ?? r.relPath;
        if (!mayAdopt(r.id, localPath, prev, adoptRenamed)) {
            const old = prev!.files[r.id];
            const lo = scan.entries.get(old.localPath);
            if (lo && !lo.isDir) files[r.id] = old;
            continue;
        }
        const l = scan.entries.get(localPath);
        if (l && !l.isDir) {
            files[r.id] = {
                remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
                remoteSize: r.size, remoteUpdatedAt: r.updatedAt, remoteVersion: r.version,
                localPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
            };
        }
    }
    return { pairId, lastFullSyncAt: now, files, folders: {}, permanentFailures };
}

/**
 * Build the next "last synced" state from what this cycle actually DID -
 * initial scan + initial snapshot + per-action results - instead of re-scanning
 * and re-fetching a full snapshot (which doubled the two most expensive
 * operations per cycle, and, being an eventually-consistent read-back, could
 * record a FAILED download as synced and freeze it forever).
 *
 * Rules, per remote file in the initial snapshot:
 * - action failed        → carry the previous record forward, so it retries;
 * - deleted remotely     → drop;
 * - downloaded           → record remote (snapshot) + local (post-write stat);
 * - version uploaded     → record remote (server result) + local (scan);
 * - moved locally        → record under the new path (rename keeps mtime);
 * - otherwise            → present on both sides ⇒ record scan + snapshot.
 * Plus one record per successfully committed NEW upload (server timestamp).
 *
 * Returns null when any upload result lacks the server timestamp (an older
 * API during rollout) - the caller then falls back to the read-back path
 * rather than guessing a timestamp and causing churn.
 */
function buildStateFromResults(
    pairId: string,
    scan: ScanResult,
    remoteById: Map<string, RemoteFile>,
    prev: SyncPairState,
    res: SyncResults,
    permanentFailures: Record<string, PermanentFailure>,
    keepLocalPath: Map<string, string> = new Map(),
    adoptRenamed: Set<string> = new Set(),
): SyncPairState | null {
    for (const u of res.uploadedNew) if (u.updatedAt === null) return null;
    for (const v of res.uploadedVersion) if (v.updatedAt === null) return null;

    const now = nowUnix();
    const files: Record<string, SyncFileRecord> = {};
    const failed = new Set(res.failedRemoteIds);
    const deletedRemote = new Set(res.deletedRemoteIds);
    const moved = new Map(res.movedLocal.map(m => [m.remoteId, m]));
    const versioned = new Map(res.uploadedVersion.map(v => [v.remoteId, v]));
    const pulled = new Map(res.downloaded.map(d => [d.remoteId, d]));

    for (const r of remoteById.values()) {
        if (failed.has(r.id)) {
            const old = prev.files[r.id];
            if (old) files[r.id] = old;
            continue;
        }
        if (deletedRemote.has(r.id)) continue;

        const pull = pulled.get(r.id);
        if (pull) {
            files[r.id] = {
                remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
                remoteSize: r.size, remoteUpdatedAt: r.updatedAt, remoteVersion: r.version,
                localPath: pull.relPath, localSize: pull.size, localMtimeMs: pull.mtimeMs, syncedAt: now,
            };
            continue;
        }

        const move = moved.get(r.id);
        // A push-mode pair keeps a server-renamed file at its local path.
        const localPath = move ? move.toPath : keepLocalPath.get(r.id) ?? r.relPath;
        if (!move && !mayAdopt(r.id, localPath, prev, adoptRenamed)) {
            // Not this record's file: keep the record where it was.
            const old = prev.files[r.id];
            const lo = scan.entries.get(old.localPath);
            if (lo && !lo.isDir) files[r.id] = old;
            continue;
        }
        // The scan predates a local move, so look the entry up at the old path.
        const l = scan.entries.get(move ? move.fromPath : localPath);
        if (!l || l.isDir) continue; // not present locally (e.g. just deleted) → not synced

        const ver = versioned.get(r.id);
        files[r.id] = {
            remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
            remoteSize: ver ? ver.size : r.size,
            remoteUpdatedAt: ver ? ver.updatedAt! : r.updatedAt,
            remoteVersion: ver ? ver.version : r.version,
            localPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
        };
    }

    // Uploads the withheld-subtree guard skipped. Their ids are absent from
    // remoteById - that absence is the whole reason they were skipped - so the
    // loop above cannot reach them, and without this they would drop out of
    // state and come back next cycle as untracked local files, which upload
    // and create their folders like any new file. Carrying the previous record
    // forward keeps them tracked, so the guard fires again rather than once.
    // The record is dropped as normal once the local file is gone.
    for (const id of res.skippedWithheldIds) {
        const old = prev.files[id];
        if (!old) continue;
        const l = scan.entries.get(old.localPath);
        if (!l || l.isDir) continue;
        files[id] = old;
    }

    // A tracked file whose upload failed although its remote record is not in
    // this snapshot (a stale listing, a refused commit, a same-name file the
    // server already holds). Same reasoning as the withheld ids above: keep
    // the old record so the file stays tracked. Dropping it is what let a
    // later run, once the listing caught up, see "unchanged locally, gone on
    // the server" and delete the edited local copy (bug report 2026-12-05,
    // issue 2). With the record kept, the next run compares it against the
    // real server file and uploads the edit as a new version.
    for (const id of res.failedRemoteIds) {
        if (remoteById.has(id) || files[id]) continue;
        const old = prev.files[id];
        if (!old) continue;
        const l = scan.entries.get(old.localPath);
        if (!l || l.isDir) continue;
        files[id] = old;
    }

    for (const u of res.uploadedNew) {
        const l = scan.entries.get(u.relPath);
        if (!l || l.isDir) continue;
        files[u.fileId] = {
            remoteId: u.fileId, remoteName: u.name, remoteFolderId: u.folderId,
            remoteSize: u.size, remoteUpdatedAt: u.updatedAt!, remoteVersion: u.version,
            localPath: u.relPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
        };
    }

    return { pairId, lastFullSyncAt: now, files, folders: {}, permanentFailures };
}

export interface CycleResult {
    plan: SyncAction[];
    applied: number;
    conflicts: number;
    failures: SyncFailure[];
    /**
     * Deletions the safety valve withheld this cycle, and why. They stay
     * pending (their state records are kept) - the caller should say so, not
     * report the run as a clean no-op.
     */
    heldBack: {
        count: number;
        reason: HoldReason | null;
        actions: ReconcilePlan["heldBack"];
        /** With reason "local-unscanned": how many local paths the scan left out (see skippedLocal). */
        unscanned?: number;
    };
    /**
     * Writes from the server left out because the local path is sensitive and
     * the refusal was already reported (or, in a dry run, would be refused).
     * Not failures: the pair is otherwise in sync. See ./sensitive-sync.ts.
     */
    skippedSensitive: SensitiveSkip[];
    /** Local paths that could not be read ("" = the root). Makes the run partial. */
    unreadable: string[];
    /**
     * push / push-safe: files whose server copy changed while the local one
     * did not. Not downloaded (the mode never does) and not absorbed either:
     * reported on every run until the local file changes and uploads.
     */
    diverged: { remoteId: string; relPath: string }[];
    /**
     * Local paths left out of the scan that make it incomplete: folders
     * deeper than the scan goes and files over the size limit. Not synced,
     * and nothing on dosya is deleted because of them.
     */
    skippedLocal: SkippedPath[];
}

export interface CycleOptions {
    /**
     * Re-attempt actions the server refused with a 403 in an earlier cycle.
     * `dosya sync run` sets this - an explicit run is the user asking to try
     * again now. `sync watch` does not, so a refused file is reported once and
     * then left alone until it changes locally. See ./permanent.ts.
     */
    retryPermanent?: boolean;
    /**
     * Apply deletions the mass-delete guard would hold back. `dosya sync run
     * --allow-deletes` sets it after the user has seen the warning. Never
     * lifts the hold for an incomplete scan or listing: those deletions are
     * not known to be real.
     */
    allowMassDelete?: boolean;
}

/**
 * One line telling the user that deletions were held back and how to proceed,
 * or null when nothing was held.
 */
export function describeHeldBack(held: CycleResult["heldBack"]): string | null {
    if (held.count === 0) return null;
    const n = `${held.count} deletion${held.count === 1 ? "" : "s"}`;
    switch (held.reason) {
        case "mass-delete":
            return `held back ${n}: this run would delete more than half of the tracked files, or every tracked file is gone from one side. `
                + `Nothing was deleted and the files will not be copied back. `
                + `Run 'dosya sync run --allow-deletes' to apply them, or restore the files.`;
        case "local-incomplete":
            return `held back ${n}: a local folder could not be read, so missing files may not really be gone. `
                + `They stay pending until the whole folder can be read.`;
        case "local-unscanned": {
            const k = held.unscanned ?? 0;
            const paths = k > 0 ? `${k} local path${k === 1 ? " is" : "s are"}` : "some local paths are";
            return `held back ${n}: ${paths} outside the scan's reach (a folder nested more than ${MAX_DEPTH} levels deep, or a file over 100 GB), `
                + `so missing files may not really be gone. Nothing was deleted; the deletions stay pending until those paths are moved within reach.`;
        }
        case "remote-incomplete":
            return `held back ${n}: the server listing was incomplete. They stay pending until the next complete listing.`;
        default:
            return `held back ${n}.`;
    }
}

/**
 * Remote names this computer's disk cannot keep apart.
 *
 * The server holds `A.txt` and `a.txt` (or a precomposed and a decomposed
 * `é.txt`) as two files. A case-insensitive, normalization-insensitive disk
 * (macOS and Windows by default) stores both under one name: the first run
 * wrote both downloads to the same local file, and the next run read the
 * "missing" twin as deleted locally and deleted it on the server. The same
 * goes for two folders whose names fold together, and for a file and a
 * folder that do.
 *
 * Returns the remote ids caught in a clash and the folded paths that clash
 * (a local path at or under one of them belongs to the clash too), with one
 * line per file for the run's failures. Empty on a case-sensitive disk.
 */
export function findNameCollisions(
    remote: Map<string, RemoteFile>,
    caseInsensitive: boolean,
    isExcluded?: (relPath: string) => boolean,
): { ids: Set<string>; foldedPaths: Set<string>; spellings: Map<string, string[]> } {
    const ids = new Set<string>();
    const foldedPaths = new Set<string>();
    const spellings = new Map<string, string[]>();
    if (!caseInsensitive) return { ids, foldedPaths, spellings };

    const fold = (p: string) => foldForMatch(p, true);
    // folded path -> the distinct ways the server spells it ("f:" file, "d:" folder)
    const seen = new Map<string, Set<string>>();
    const note = (key: string, spelled: string) => {
        let set = seen.get(key);
        if (!set) { set = new Set(); seen.set(key, set); }
        set.add(spelled);
    };
    const files = [...remote.values()].filter(r => !isExcluded?.(r.relPath));
    for (const r of files) {
        note(fold(r.relPath), `f:${r.relPath}`);
        const segs = r.relPath.split("/");
        for (let i = 1; i < segs.length; i++) {
            const dir = segs.slice(0, i).join("/");
            note(fold(dir), `d:${dir}`);
        }
    }
    for (const [key, set] of seen) {
        if (set.size > 1) {
            foldedPaths.add(key);
            spellings.set(key, [...set].map(x => x.slice(2)).sort());
        }
    }
    if (foldedPaths.size === 0) return { ids, foldedPaths, spellings };
    for (const r of files) {
        if (inCollision(fold(r.relPath), foldedPaths)) ids.add(r.id);
    }
    return { ids, foldedPaths, spellings };
}

/** True when a folded path is, or lies under, one of the clashing paths. */
function inCollision(folded: string, clashing: Set<string>): boolean {
    if (clashing.has(folded)) return true;
    const segs = folded.split("/");
    for (let i = 1; i < segs.length; i++) {
        if (clashing.has(segs.slice(0, i).join("/"))) return true;
    }
    return false;
}

/** The "not synced" line for something the plan left alone on purpose. */
export function noticeFailure(n: ReconcileNotice): SyncFailure {
    if (n.kind === "renamed-into-excluded") {
        return {
            action: `renamed-on-dosya ${n.localPath}`,
            path: n.localPath,
            pending: true,
            error: `${n.localPath} was renamed or moved on dosya to ${n.remotePath}, a path this pair ignores. `
                + `The local copy was kept and is no longer synced. Move the file back on dosya, or remove the local copy, to clear this.`,
        };
    }
    return {
        action: `renamed-on-dosya ${n.localPath}`,
        path: n.localPath,
        pending: true,
        error: `${n.localPath} was renamed or moved on dosya to ${n.remotePath}, but a different local file is already at ${n.remotePath}. `
            + `Neither file was changed. Rename or move the local ${n.remotePath} to let the rename through.`,
    };
}

/**
 * Tracked files the server renamed onto a path where a local file already
 * sits, and that local file holds the same bytes (size, and SHA-256 against
 * the server's content_hash). Only these are paired with the file at the new
 * path; see mayAdopt. Without a server hash, equal size alone is not proof.
 */
async function findRenamedOntoIdentical(
    root: string,
    local: Map<string, { size: number; isDir: boolean }>,
    remote: Map<string, RemoteFile>,
    state: SyncPairState,
): Promise<Set<string>> {
    const out = new Set<string>();
    for (const rec of Object.values(state.files)) {
        const r = remote.get(rec.remoteId);
        if (!r || r.relPath === rec.localPath || !r.contentHash) continue;
        const l = local.get(r.relPath);
        if (!l || l.isDir || l.size !== r.size) continue;
        try {
            if (await sha256File(join(root, r.relPath)) === r.contentHash) out.add(r.id);
        } catch {
            /* unreadable now: treated as a different file */
        }
    }
    return out;
}

/**
 * Untracked files present on both sides at the same path with the same bytes:
 * same size, and the local SHA-256 equals the server's content_hash. Only
 * files the server has hashed qualify; without a hash, equal size alone is not
 * proof, and the pair goes through the usual conflict handling.
 */
async function findIdentical(
    root: string,
    local: Map<string, { size: number; isDir: boolean }>,
    remote: Map<string, RemoteFile>,
    state: SyncPairState,
): Promise<Set<string>> {
    const trackedLocal = new Set(Object.values(state.files).map(r => r.localPath));
    const out = new Set<string>();
    const candidates = [...remote.values()].filter(r => {
        if (state.files[r.id] || !r.contentHash || trackedLocal.has(r.relPath)) return false;
        const l = local.get(r.relPath);
        return !!l && !l.isDir && l.size === r.size;
    });
    for (const r of candidates) {
        try {
            if (await sha256File(join(root, r.relPath)) === r.contentHash) out.add(r.relPath);
        } catch {
            /* unreadable now: leave it to the normal plan */
        }
    }
    return out;
}

/**
 * The sync root must be there before anything is compared against it. A
 * missing root (an unplugged disk, an unmounted share) used to scan as an
 * empty folder: a push-safe backup then reported a clean run with nothing
 * uploaded, and other modes leaned on the incomplete-scan hold alone to keep
 * from reading every file as deleted.
 */
async function requireRoot(root: string): Promise<void> {
    let st;
    try {
        st = await stat(root);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        throw new Error(code === "ENOENT"
            ? `the local folder ${root} does not exist (a disk or share that is not mounted?). Nothing was synced and nothing was deleted on either side.`
            : `the local folder ${root} cannot be read (${(err as Error).message}). Nothing was synced and nothing was deleted on either side.`);
    }
    if (!st.isDirectory()) {
        throw new Error(`the local sync path ${root} is not a folder. Nothing was synced and nothing was deleted on either side.`);
    }
}

/** One full reconcile+apply cycle for a pair. `dryRun` plans without transferring. */
export async function runCycle(
    client: DosyaClient,
    pair: SyncPair,
    dryRun: boolean,
    onProgress?: SyncProgressFn,
    opts: CycleOptions = {},
): Promise<CycleResult> {
    const remote = new SyncRemote(client, pair.remoteWorkspaceId);
    const isExcluded = pairExcludes(pair);

    await requireRoot(pair.local);
    // Read first: a damaged state stops the pair before any transfer.
    const state = loadState(pair.id);

    onProgress?.({ kind: "scan" });
    const scan = await scanLocal(pair.local, isExcluded, { oneFileSystem: pair.oneFileSystem });
    if (scan.unreadable.includes("")) {
        throw new Error(`the local folder ${pair.local} cannot be read. Nothing was synced and nothing was deleted on either side.`);
    }
    onProgress?.({ kind: "snapshot" });
    // Hashes let a download be checked against the server's checksum and an
    // untracked pair of identical files be matched instead of conflicted.
    const snap = await remote.snapshot(pair.remoteFolderId, { hashes: true });
    const remoteById = buildRemotePaths(snap.files, snap.folders, pair.remoteFolderId);

    // Names this disk cannot keep apart are left out of the plan entirely,
    // on both sides and in the state: never downloaded, uploaded or deleted.
    const caseInsensitive = CASE_INSENSITIVE_FS || probeCaseInsensitive(pair.local);
    const clash = findNameCollisions(remoteById, caseInsensitive, isExcluded);
    // Server files nested deeper than the local scan goes are left out the
    // same way (see deeperThanScan). Downloaded, such a file lands where no
    // scan can see it: the record then reads as "gone locally" on every run
    // (held only by the unseen-path check), and a new server version is never
    // fetched. The two sides must agree on what is syncable, so nothing is
    // planned for it in either direction, and a tracked record whose server
    // copy moved that deep keeps its local copy exactly where it is.
    const tooDeep = new Set<string>();
    const tooDeepLocalPaths = new Set<string>();
    for (const r of remoteById.values()) {
        if (!deeperThanScan(r.relPath) || isExcluded(r.relPath)) continue;
        tooDeep.add(r.id);
        const rec = state.files[r.id];
        if (rec) tooDeepLocalPaths.add(rec.localPath);
    }
    const collisionFailures: SyncFailure[] = [];
    let planRemote = remoteById;
    let planLocal = scan.entries;
    let planState = state;
    if (clash.ids.size > 0 || tooDeep.size > 0) {
        const fold = (p: string) => foldForMatch(p, true);
        const clashes = (rel: string) => clash.ids.size > 0 && inCollision(fold(rel), clash.foldedPaths);
        planRemote = new Map([...remoteById].filter(([id]) => !clash.ids.has(id) && !tooDeep.has(id)));
        planLocal = new Map([...scan.entries].filter(([rel]) => !clashes(rel) && !tooDeepLocalPaths.has(rel)));
        planState = {
            ...state,
            files: Object.fromEntries(Object.entries(state.files).filter(([id, rec]) =>
                !clash.ids.has(id) && !tooDeep.has(id) && !clashes(rec.localPath))),
        };
        for (const id of tooDeep) {
            const r = remoteById.get(id)!;
            collisionFailures.push({
                action: `too-deep ${r.relPath}`,
                path: r.relPath,
                pending: true,
                error: `not synced: ${r.relPath} on dosya is nested more than ${MAX_DEPTH} folders deep, further than sync looks on this computer. `
                    + `It is not downloaded, any local copy is left where it is, and nothing is deleted on either side. `
                    + `Move it to a shallower folder on dosya to sync it.`,
            });
        }
        if (tooDeep.size > 0) debug(`sync: ${tooDeep.size} remote file(s) left out: nested deeper than the scan goes`);
        for (const id of clash.ids) {
            const r = remoteById.get(id)!;
            const f = fold(r.relPath);
            const key = [...clash.foldedPaths].find(k => f === k || f.startsWith(`${k}/`))!;
            collisionFailures.push({
                action: `name-clash ${r.relPath}`,
                path: r.relPath,
                pending: true,
                error: `not synced: dosya has names here that differ only in upper/lower case or accent encoding `
                    + `(${(clash.spellings.get(key) ?? []).join(", ")}), and this computer's disk treats them as one name. `
                    + `Rename one of them on dosya. Until then none of them is downloaded, uploaded or deleted.`,
            });
        }
        debug(`sync: ${clash.ids.size} remote file(s) left out: names that fold together on this disk`);
    }

    const identical = await findIdentical(pair.local, planLocal, planRemote, planState);
    const renamedOntoIdentical = await findRenamedOntoIdentical(pair.local, planLocal, planRemote, planState);

    const plan = reconcilePlan({
        local: planLocal,
        remote: planRemote,
        state: planState,
        mode: pair.syncMode,
        conflictStrategy: pair.conflictStrategy,
        localIncomplete: scan.incomplete,
        remoteIncomplete: snap.truncated,
        isExcluded,
        allowMassDelete: opts.allowMassDelete === true,
        identical,
        renamedOntoIdentical,
        localUnseen: makeUnseenCheck(scan.skipped),
    });
    const planned = plan.actions;
    const noticeFailures = plan.notices.map(noticeFailure);
    const skippedLocal = scan.skipped.filter(s => s.reason === "too-deep" || s.reason === "too-large");
    // The planner holds deletions for any incomplete scan. Say why: a folder
    // that could not be read, or paths the scan left out on purpose because
    // they are beyond its reach (too deep, too large) - a different fix.
    const holdReason: HoldReason | null = plan.holdReason === "local-incomplete" && scan.unreadable.length === 0 && skippedLocal.length > 0
        ? "local-unscanned"
        : plan.holdReason;
    const heldBack: CycleResult["heldBack"] = {
        count: plan.heldBack.length, reason: holdReason, actions: plan.heldBack,
        ...(holdReason === "local-unscanned" ? { unscanned: skippedLocal.length } : {}),
    };
    if (plan.heldBack.length > 0) {
        debug(`sync: held back ${plan.heldBack.length} deletion(s) (${holdReason})`);
    }
    const diverged = plan.diverged;
    // Records to keep exactly as they were: the clashing names (left alone
    // until renamed) and push-mode divergences (reported again next run).
    // Plus what the plan left alone on purpose (see ReconcilePlan.keepRecords).
    const keepRecords = [...clash.ids, ...diverged.map(d => d.remoteId), ...plan.keepRecords];
    for (const rec of Object.values(state.files)) {
        if (!planState.files[rec.remoteId]) keepRecords.push(rec.remoteId);
    }

    // Leave out what the server already refused with a 403 for an unchanged
    // file - the reconciler plans it again every cycle, and without this the
    // watcher retried and logged each refusal forever.
    const gate = suppressPermanentFailures(planned, state.permanentFailures, scan.entries, opts.retryPermanent === true);
    if (gate.suppressed.length > 0) {
        debug(`sync: ${gate.suppressed.length} path(s) skipped after an earlier permission refusal; 'dosya sync run' retries them`);
    }

    // Leave out writes to sensitive local paths that were already refused and
    // reported for this same server file. A first-time one stays in the plan:
    // the executor refuses it and reports it. An explicit run does not retry
    // these - the answer is this pair's own setting, not the server's.
    const sens = gateSensitiveWrites(gate.actions, state.sensitiveRefusals ?? {}, remoteById, {
        allow: pair.allowSensitive === true,
        dryRun,
    });
    const actions = sens.actions;
    const skippedSensitive = sens.skipped;
    // A conflict whose pull was skipped still uploads its local edit, so its
    // record follows that upload like any other.
    const skippedIds = [...new Set(skippedSensitive.filter(s => !s.uploadInstead).map(s => s.remoteId))];
    if (skippedSensitive.length > 0) {
        debug(`sync: ${skippedSensitive.length} write(s) to sensitive local paths skipped (pair does not allow them)`);
    }

    const extra = { unreadable: scan.unreadable, diverged, skippedLocal };
    const planFailures = [...collisionFailures, ...noticeFailures];

    if (dryRun) {
        return { plan: actions, applied: 0, conflicts: actions.filter(a => a.kind === "conflict").length, failures: planFailures, heldBack, skippedSensitive, ...extra };
    }

    // No actions → local and remote already agree. Persist state from the scan
    // and snapshot we already have and skip the finalize re-scan + re-snapshot
    // entirely - this is the common steady-state (e.g. a cron re-run of an
    // unchanged tree), where re-fetching a full paginated snapshot is pure waste.
    if (actions.length === 0) {
        const next = buildState(pair.id, scan, remoteById, gate.permanent, plan.keepLocalPath, state, renamedOntoIdentical);
        carryHeldBack(next.files, state, plan.heldBack);
        restoreRefused(next.files, state, [...skippedIds, ...keepRecords]);
        next.sensitiveRefusals = sens.carried;
        saveState(next);
        return { plan: actions, applied: 0, conflicts: 0, failures: planFailures, heldBack, skippedSensitive, ...extra };
    }

    onProgress?.({
        kind: "plan",
        uploads: actions.filter(a => a.kind === "upload-new" || a.kind === "upload-update").length,
        downloads: actions.filter(a => a.kind === "download-new" || a.kind === "download-update" || a.kind === "conflict").length,
        deletes: actions.filter(a => a.kind === "delete-local" || a.kind === "delete-remote").length,
    });

    const result = await applyActions(remote, pair, actions, snap.folders, onProgress, remoteById);

    onProgress?.({ kind: "finalize" });

    // This cycle's refusals join the carried-forward ones, stamped with the
    // local file's identity so a later local change lifts them.
    const permanent = recordPermanentFailures(gate.permanent, result.results.permanentFailures, scan.entries, nowUnix());

    // This cycle's sensitive refusals join the ones still standing, stamped
    // with the server file's identity so a new version is reported afresh.
    const sensitiveRefusals: Record<string, SensitiveRefusal> = { ...sens.carried };
    for (const r of result.results.refusedSensitive) {
        const rf = remoteById.get(r.remoteId);
        if (!rf) continue;
        sensitiveRefusals[r.remoteId] = {
            path: r.path, reason: r.reason,
            remoteUpdatedAt: rf.updatedAt, remoteSize: rf.size, remoteVersion: rf.version, refusedAt: nowUnix(),
        };
    }
    // A skipped write is, for the state, a write that did not happen: keep
    // the previous record exactly as a failed action does.
    result.results.failedRemoteIds.push(...skippedIds);

    // Build the next state from what this cycle actually did - no second scan,
    // no second snapshot. See buildStateFromResults.
    const built = buildStateFromResults(pair.id, scan, remoteById, state, result.results, permanent, plan.keepLocalPath, renamedOntoIdentical);
    if (built) {
        carryHeldBack(built.files, state, plan.heldBack);
        restoreRefused(built.files, state, keepRecords);
        built.sensitiveRefusals = sensitiveRefusals;
        saveState(built);
    } else {
        // The server didn't return result timestamps (older API during rollout)
        // - fall back to the read-back: re-scan + re-snapshot and record what
        // both sides look like now.
        const scan2 = await scanLocal(pair.local, isExcluded, { oneFileSystem: pair.oneFileSystem });
        const snap2 = await remote.snapshot(pair.remoteFolderId);
        const remoteById2 = buildRemotePaths(snap2.files, snap2.folders, pair.remoteFolderId);
        // Files this cycle moved or wrote are at their new paths on purpose.
        const adopt = new Set([
            ...renamedOntoIdentical,
            ...result.results.movedLocal.map(m => m.remoteId),
            ...result.results.downloaded.map(d => d.remoteId),
        ]);
        const next = buildState(pair.id, scan2, remoteById2, permanent, plan.keepLocalPath, state, adopt);
        carryHeldBack(next.files, state, plan.heldBack);
        restoreRefused(next.files, state, [...skippedIds, ...result.results.refusedSensitive.map(r => r.remoteId), ...result.results.failedRemoteIds, ...keepRecords]);
        next.sensitiveRefusals = sensitiveRefusals;
        saveState(next);
    }

    return {
        plan: actions, applied: result.applied, conflicts: result.conflicts,
        failures: [...planFailures, ...result.failures], heldBack, skippedSensitive, ...extra,
    };
}
