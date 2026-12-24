import { stat } from "fs/promises";
import { nowUnix } from "@dosya-dev/shared";
import { CalledOffError, DosyaClient } from "../client";
import { pairExcludes, diskKey, probeCaseInsensitive, settingsAmong, CASE_INSENSITIVE_FS } from "./config";
import { sha256File } from "./hash";
import { loadState, saveState } from "./state";
import { join } from "path";
import { scanLocal, makeUnseenCheck, deeperThanScan, MAX_DEPTH, type ScanResult, type SkippedPath, type LocalEntry } from "./scan";
import { SyncRemote, buildRemotePaths } from "./remote";
import { markWhatSettles, reconcilePlan, type Diverged, type HoldReason, type ReconcileInput, type ReconcilePlan, type ReconcileNotice } from "./reconcile";
import { applyActions, type SyncFailure, type SyncResults } from "./executor";
import { findLockedFolders, type LockedReport } from "./locked-folders";
import type { LocalEdits } from "./local-edits";
import { recordPermanentFailures, refusedDeletions, suppressPermanentFailures } from "./permanent";
import { dropBlockedDownloads, firstTimeFailures, gateSensitiveWrites, type SensitiveSkip } from "./sensitive-sync";
import { setIgnoredAside } from "./ignored-records";
import { findEdits, rememberBytes } from "./sensitive-edits";
import { countRenamedElsewhere, followRenames, folderMoves } from "./sensitive-renames";
import { debug } from "../output";
import type { SyncPair, SyncFileRecord, RemoteFile, SyncAction, SyncProgressFn, PermanentFailure, SensitiveRefusal, LocalStamp } from "./types";

/** What one cycle saw, planned and did: everything the next records are built from. */
interface CycleFacts {
    /** The records the cycle started from. */
    prev: Record<string, SyncFileRecord>;
    scan: ScanResult;
    /** The whole listing, with the files that were left out of the plan. */
    remoteById: Map<string, RemoteFile>;
    plan: ReconcilePlan;
    /** What the executor did, or null when there was nothing to do. */
    results: SyncResults | null;
    /** Server ids whose record stays exactly as it is, on top of those the plan names. */
    untouched: string[];
    /** Server ids of planned uploads that were not tried, because the server refused them before. */
    notTried: string[];
}

/**
 * The records the next run starts from, built from what this one DID. A second
 * scan and listing at the end would record whatever changed meanwhile.
 *
 * THE RULE: a record says "the file here and the file on dosya held the same
 * bytes". One is made only when this run carried the bytes from one side to
 * the other, or compared their checksums. Every other file keeps the record it
 * had, with what it says about the bytes unchanged, or has none.
 *
 * Two files under one name prove nothing. A file that was put on dosya in
 * place of another one used to be recorded unseen: the next run then took it
 * for deleted on one of the two sides, and deleted it on the other.
 */
function buildRecords(c: CycleFacts): Record<string, SyncFileRecord> {
    const { prev, scan, remoteById, plan, results } = c;
    const files: Record<string, SyncFileRecord> = {};
    const now = nowUnix();
    // Local moves run after the transfers, so a file may be at another path
    // now than where its bytes were read or written.
    const movedTo = new Map(results?.movedLocal.map(m => [m.remoteId, m.toPath]));
    // Local path -> the server file whose copy this run put or found there. No
    // other record keeps such a path: it would be paired with that copy.
    const holder = new Map(results?.movedLocal.map(m => [m.toPath, m.remoteId]));

    // 1) Files whose bytes were carried or compared. That stands, also when a
    //    later step for the same file failed.
    const record = (r: Omit<RemoteFile, "relPath">, path: string, local: LocalStamp): void => {
        const localPath = movedTo.get(r.id) ?? path;
        holder.set(localPath, r.id);
        files[r.id] = {
            remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
            remoteSize: r.size, remoteUpdatedAt: r.updatedAt, remoteVersion: r.version,
            localPath, localSize: local.size, localMtimeMs: local.mtimeMs, syncedAt: now,
        };
    };
    // An older server does not say when it stored an upload. 0 counts as
    // "touched since", the cautious answer, until the next listing tells.
    const storedAt = (at: number | null) => at ?? 0;
    for (const [id, path] of plan.matched) {
        const [r, local] = [remoteById.get(id)!, scan.entries.get(path)!];
        record(r, path, local);
        if (r.size !== local.size) files[id].sizesMayDiffer = true;
    }
    for (const d of results?.downloaded ?? []) {
        record(remoteById.get(d.remoteId)!, d.localPath, d);
        if (d.sizesMayDiffer) files[d.remoteId].sizesMayDiffer = true;
    }
    for (const u of results?.uploadedVersion ?? []) {
        record({ ...remoteById.get(u.remoteId)!, size: u.size, updatedAt: storedAt(u.updatedAt), version: u.version }, u.localPath, u.local);
    }
    for (const u of results?.uploadedNew ?? []) {
        record({ id: u.fileId, name: u.name, folderId: u.folderId, size: u.size, updatedAt: storedAt(u.updatedAt), version: u.version }, u.relPath, u.local);
    }

    // 2) Every other file: carry its record on, or let it go.
    const failed = new Set(results?.failedRemoteIds);
    const untouched = new Set([...c.untouched, ...plan.keepRecords, ...plan.heldBack.map(a => a.remoteId)]);
    // The server file is gone, but this copy is not dealt with yet: its upload
    // failed or was held back, or the file that took its name was not fetched.
    // Without its record it would count as a new file on the next run, which
    // would rebuild a withheld folder for it, or put it over the new one.
    const pending = new Set([...failed, ...(results?.skippedWithheldIds ?? []), ...c.notTried]);
    for (const [id, path] of plan.replaced) {
        if (holder.has(path)) continue;
        pending.add(id);
        delete files[id]; // made above for a copy under its new name: the old one stays instead
    }
    const gone = new Set([...plan.staleClaims, ...(results?.deletedRemoteIds ?? [])]);
    for (const [id, old] of Object.entries(prev)) {
        const localPath = movedTo.get(id) ?? old.localPath;
        if (files[id] || gone.has(id) || (holder.get(localPath) ?? id) !== id) continue;
        const r = remoteById.get(id);
        const keep = localPath === old.localPath ? old : { ...old, localPath };
        if (untouched.has(id) || (r && failed.has(id))) { files[id] = keep; continue; }
        const local = scan.entries.get(old.localPath);
        if (!local || local.isDir) continue; // gone here, or ignored now
        if (r) {
            // Its name, folder and time may move on without the bytes changing.
            files[id] = keep === old && r.name === old.remoteName && r.folderId === old.remoteFolderId && r.updatedAt === old.remoteUpdatedAt
                ? old
                : { ...keep, remoteName: r.name, remoteFolderId: r.folderId, remoteUpdatedAt: r.updatedAt };
        } else if (pending.has(id)) {
            files[id] = keep;
        }
    }
    return files;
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
    diverged: Diverged[];
    /**
     * Local paths left out of the scan that make it incomplete: folders
     * deeper than the scan goes and files over the size limit. Not synced,
     * and nothing on dosya is deleted because of them.
     */
    skippedLocal: SkippedPath[];
    /** Local paths of files that were synced until now and that an ignore rule covers since. Only this run names them. */
    newlyIgnored: string[];
    /** Folders that are locked on dosya and therefore not synced now. */
    locked: LockedReport;
    /** pull / pull-safe: files that were edited here. The mode never uploads; they are named on every run. */
    localEdits: LocalEdits;
    /** Copies of the CLI's own settings in the remote folder. Named on every run until they are gone. */
    settingsOnDosya: string[];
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
    /**
     * Set by a watch that runs while files still change: the deletions its
     * last run held (see deletionKey). They are only carried out when they are
     * the same again. The guard above looks at one run, so a long deletion
     * that is cut into slices would pass it slice by slice.
     */
    deletionsBefore?: string;
    /**
     * Asked during the run: true once the pair is not what it was at the start
     * (`sync remove`, or a removed pair that was added again in another mode).
     * The run then ends with a CalledOffError and leaves no record.
     */
    over?: () => boolean;
}

/**
 * One line telling the user that deletions were held back and how to proceed,
 * or null when nothing was held.
 */
export function describeHeldBack(held: CycleResult["heldBack"], pairId: string): string | null {
    if (held.count === 0 || held.reason === "still-changing") return null; // settles by itself
    const n = `${held.count} deletion${held.count === 1 ? "" : "s"}`;
    switch (held.reason) {
        case "mass-delete":
            return `held back ${n}: this run would delete more than half of the tracked files, or every tracked file is gone from one side. `
                + `Nothing was deleted and the files will not be copied back. `
                + `To see them: dosya sync run ${pairId} --dry-run. To apply them: dosya sync run ${pairId} --allow-deletes. Or restore the files.`;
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

    const fold = (p: string) => diskKey(p, true);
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
    if (n.kind === "different-file") {
        return {
            action: `name-in-use ${n.localPath}`,
            path: n.localPath,
            pending: true,
            error: n.notUploaded
                ? `${n.localPath} was not uploaded: another file has this name on dosya. `
                    + `Neither was changed. Rename the one on this computer to upload it as well.`
                : n.settlesItself
                    ? `not downloaded yet: ${n.remotePath} on dosya is a new file, and the one that has this name here was renamed there. `
                        + `That one moves out of the way first, and a later run downloads the new one. You do not have to do anything.`
                    : `${n.remotePath} on dosya is a different file from ${n.localPath} on this computer. `
                        + `Neither was changed. Rename one of the two to sync both.`,
        };
    }
    return {
        action: `renamed-on-dosya ${n.localPath}`,
        path: n.localPath,
        pending: true,
        error: n.settlesItself
            ? `not renamed yet: ${n.localPath} was renamed or moved on dosya to ${n.remotePath}, and the file that has this name here moves out of the way first. `
                + `A later run renames it. You do not have to do anything.`
            : `${n.localPath} was renamed or moved on dosya to ${n.remotePath}, but a different local file is already at ${n.remotePath}. `
            + `Neither file was changed. Rename or move the local ${n.remotePath} to let the rename through.`,
    };
}

/** What was read of local files, so that `sync watch` does not read an unchanged one again in every cycle. */
const readBefore = new Map<string, LocalStamp & { sha256: string }>();

/** The SHA-256 of a local file; undefined when it cannot be read, or is not the file the scan saw any more. */
async function readSha256(full: string, scanned: LocalStamp): Promise<string | undefined> {
    const known = readBefore.get(full);
    if (known && known.size === scanned.size && known.mtimeMs === scanned.mtimeMs) return known.sha256;
    let own: string;
    try {
        own = await sha256File(full);
        const now = await stat(full);
        if (now.size !== scanned.size || now.mtimeMs !== scanned.mtimeMs) return undefined;
    } catch {
        return undefined;
    }
    readBefore.set(full, { size: scanned.size, mtimeMs: scanned.mtimeMs, sha256: own });
    return own;
}

/**
 * Plan the cycle. Where the plan had to do without the checksums of a pair,
 * they are compared, and it is made again if they say something else than it
 * assumed (see ReconcilePlan.compare). Only files the server has hashed can
 * be: without a hash, equal size is no proof, and they get the usual handling.
 * `records` are brought up to date with what was learned about the local files.
 */
async function planWithChecksums(
    root: string,
    input: Omit<ReconcileInput, "sameBytes" | "asRecorded">,
    records: Record<string, SyncFileRecord>,
): Promise<ReconcilePlan> {
    const key = (remoteId: string, localPath: string, asRecorded?: true) => `${asRecorded ? "record" : "server"}\0${remoteId}\0${localPath}`;
    const compared = new Map<string, boolean | undefined>();
    let unchanged: Map<string, SyncFileRecord> | undefined;
    /** The record of a file that has not changed since, by path. */
    const unchangedRecord = (localPath: string): SyncFileRecord | undefined => {
        unchanged ??= new Map(Object.values(input.state.files).flatMap(rec => {
            const l = input.local.get(rec.localPath);
            const honest = rec.localSize === rec.remoteSize || rec.sizesMayDiffer;
            return honest && l && !l.isDir && l.size === rec.localSize && l.mtimeMs === rec.localMtimeMs ? [[rec.localPath, rec] as const] : [];
        }));
        return unchanged.get(localPath);
    };
    /**
     * The checksum of a local file. What is learned goes into the records, so
     * that the next scheduled run does not read a large file again that stays
     * different from the server's.
     */
    const localSha256 = async (localPath: string): Promise<string | undefined> => {
        const rec = unchangedRecord(localPath);
        if (rec?.sha256) return rec.sha256;
        const own = await readSha256(join(root, localPath), input.local.get(localPath)!);
        if (rec && own) records[rec.remoteId] = { ...records[rec.remoteId], sha256: own };
        return own;
    };
    for (;;) {
        const plan = reconcilePlan({
            ...input,
            sameBytes: (id, path) => compared.get(key(id, path)),
            asRecorded: (id, path) => compared.get(key(id, path, true)),
        });
        let planAgain = false;
        for (const { remoteId, localPath, asRecorded } of plan.compare) {
            const k = key(remoteId, localPath, asRecorded);
            if (compared.has(k)) continue;
            const local = input.local.get(localPath)!;
            const own = await localSha256(localPath);
            const [other, assumed] = asRecorded
                ? [records[remoteId].sha256, undefined]
                : [input.remote.get(remoteId)!.contentHash, local.size === input.remote.get(remoteId)!.size ? false : undefined];
            const same = own === undefined ? undefined : own === other;
            compared.set(k, same);
            if (same !== undefined && same !== assumed) planAgain = true;
            // Only saved again: it is the file of the record, with a new time.
            if (asRecorded && same) records[remoteId] = { ...records[remoteId], localSize: local.size, localMtimeMs: local.mtimeMs };
        }
        if (!planAgain) return plan;
    }
}

/**
 * The sync root must be there before anything is compared against it. A
 * missing root (an unplugged disk, an unmounted share) used to scan as an
 * empty folder: a push-safe backup then reported a clean run with nothing
 * uploaded, and other modes leaned on the incomplete-scan hold alone to keep
 * from reading every file as deleted.
 */
export async function requireRoot(root: string): Promise<void> {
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

/** The scan, the planner and the records ask about the same files: each is matched with the patterns once per cycle. */
function rememberAnswers(isExcluded: (relPath: string, isFolder?: boolean) => boolean): typeof isExcluded {
    const files = new Map<string, boolean>();
    return (relPath, isFolder) => {
        if (isFolder) return isExcluded(relPath, true);
        let hit = files.get(relPath);
        if (hit === undefined) files.set(relPath, hit = isExcluded(relPath));
        return hit;
    };
}

/**
 * pull / pull-safe on a disk that folds case: a file that is here in another
 * upper or lower case than its record is that file. The mode sends no names to
 * dosya, and fetching it under the recorded one failed on every run, because
 * the disk said that the name was taken. (In the other modes it is a rename
 * made here.)
 */
function nameAsRecorded(entries: Map<string, LocalEntry>, records: Record<string, SyncFileRecord>, root: string): void {
    const missing = Object.values(records).filter(rec => !entries.has(rec.localPath));
    if (missing.length === 0 || !probeCaseInsensitive(root)) return;
    const recorded = new Set(Object.values(records).map(rec => rec.localPath));
    const spare = new Map([...entries.keys()].filter(path => !recorded.has(path)).map(path => [diskKey(path, true), path]));
    for (const { localPath } of missing) {
        const here = spare.get(diskKey(localPath, true));
        const entry = here === undefined ? undefined : entries.get(here);
        if (here === undefined || !entry || entry.isDir) continue;
        entries.delete(here);
        entries.set(localPath, entry);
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
    const remote = new SyncRemote(opts.over ? client.whileNot(opts.over) : client, pair.remoteWorkspaceId);
    // Before anything in the folder is read: on a share that hangs, that would
    // hold up every other pair, and the signal that is to end the watch.
    await requireRoot(pair.local);
    const isExcluded = rememberAnswers(pairExcludes(pair));
    // Read first: a damaged state stops the pair before any transfer.
    const loaded = loadState(pair.id);

    onProgress?.({ kind: "scan" });
    const scan = await scanLocal(pair.local, isExcluded, { oneFileSystem: pair.oneFileSystem });
    if (scan.unreadable.includes("")) {
        throw new Error(`the local folder ${pair.local} cannot be read. Nothing was synced and nothing was deleted on either side.`);
    }
    if (pair.syncMode === "pull" || pair.syncMode === "pull-safe") nameAsRecorded(scan.entries, loaded.files, pair.local);
    onProgress?.({ kind: "snapshot" });
    // Hashes let a download be checked against the server's checksum and an
    // untracked pair of identical files be matched instead of conflicted.
    const snap = await remote.snapshot(pair.remoteFolderId, { hashes: true });
    const remoteById = buildRemotePaths(snap.files, snap.folders, pair.remoteFolderId);
    const { state, ignored, newlyIgnored } = setIgnoredAside(loaded, isExcluded, scan.entries, remoteById, snap.truncated || snap.withheld.length > 0);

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
        const fold = (p: string) => diskKey(p, true);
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

    const locked = findLockedFolders({
        withheld: snap.withheld, rootFolderId: pair.remoteFolderId, state, local: scan.entries,
        remote: remoteById, folders: snap.folders, fold: p => diskKey(p, caseInsensitive),
    });
    if (locked) {
        planLocal = new Map([...planLocal].filter(([rel]) => !locked.covers(rel)));
        planState = { ...planState, files: Object.fromEntries(Object.entries(planState.files).filter(([id]) => !locked.records.has(id))) };
    }

    const moves = folderMoves({ root: pair.local, rootFolderId: pair.remoteFolderId, state, folders: snap.folders, truncated: snap.truncated });
    const records = { ...state.files };
    const startedAt = nowUnix();
    const retryRefused = opts.retryPermanent === true;
    const plan = await planWithChecksums(pair.local, {
        local: planLocal,
        remote: planRemote,
        state: planState,
        mode: pair.syncMode,
        conflictStrategy: pair.conflictStrategy,
        localIncomplete: scan.incomplete,
        remoteIncomplete: snap.truncated,
        isExcluded,
        allowMassDelete: opts.allowMassDelete === true,
        deletionsBefore: opts.deletionsBefore,
        renamedButRefused: pair.allowSensitive === true ? 0 : countRenamedElsewhere(moves, planState, planRemote),
        localUnseen: makeUnseenCheck(scan.skipped),
        refusedDeletions: retryRefused ? undefined : refusedDeletions(state.permanentFailures, startedAt),
    }, records);
    const planned = plan.actions;
    const beyondReach = scan.skipped.filter(s => s.reason === "too-deep" || s.reason === "too-large");
    // A file that was synced before iCloud took it off this disk is on dosya.
    // One that never was is not, and only this line says so.
    const known = new Set<string>();
    if (scan.skipped.some(s => s.reason === "in-icloud")) {
        for (const r of Object.values(state.files)) {
            for (let at = r.localPath.length; at > 0; at = r.localPath.lastIndexOf("/", at - 1)) known.add(r.localPath.slice(0, at));
        }
    }
    const notOnDosya = pair.syncMode.startsWith("pull") ? [] : scan.skipped.filter(s => s.reason === "in-icloud" && !known.has(s.path) && !isExcluded(s.path));
    const skippedLocal = [...beyondReach, ...notOnDosya];
    // The planner holds deletions for any incomplete scan. Say why: a folder
    // that could not be read, or paths the scan left out on purpose because
    // they are beyond its reach (too deep, too large) - a different fix.
    const holdReason: HoldReason | null = plan.holdReason === "local-incomplete" && scan.unreadable.length === 0 && beyondReach.length > 0
        ? "local-unscanned"
        : plan.holdReason;
    const heldBack: CycleResult["heldBack"] = {
        count: plan.heldBack.length, reason: holdReason, actions: plan.heldBack,
        ...(holdReason === "local-unscanned" ? { unscanned: beyondReach.length } : {}),
    };
    if (plan.heldBack.length > 0) {
        debug(`sync: held back ${plan.heldBack.length} deletion(s) (${holdReason})`);
    }
    const diverged = plan.diverged;
    // Never planned, so left exactly as they were: clashing names, files nested too deep and locked folders.
    const leftOut = planState === state ? [] : Object.keys(state.files).filter(id => !planState.files[id]);

    // Leave out what the server already refused with a 403 for an unchanged
    // file - the reconciler plans it again every cycle, and without this the
    // watcher retried and logged each refusal forever.
    const gate = suppressPermanentFailures(planned, state.permanentFailures, scan.entries, retryRefused, startedAt);
    const tried = new Set(gate.actions);
    const notTried = planned.flatMap(a => (a.kind === "upload-new" && a.remoteId && !tried.has(a) ? [a.remoteId] : []));
    if (gate.suppressed.length > 0) {
        debug(`sync: ${gate.suppressed.length} path(s) skipped after an earlier permission refusal; 'dosya sync run' retries them`);
    }

    // Leave out writes to sensitive local paths that were already refused and
    // reported, and uploads over a refused version. A first-time download
    // stays in the plan: the executor refuses it and reports it. An explicit
    // run does not retry these - the answer is this pair's own setting, not
    // the server's.
    const guarded = pair.allowSensitive !== true;
    const toGate = guarded
        ? await followRenames(gate.actions, {
            root: pair.local, moves, remote: remoteById, records,
            matched: plan.matched, keepRecords: plan.keepRecords, unreadable: scan.unreadable,
        })
        : gate.actions;
    const edits = guarded && pair.syncMode === "two-way"
        ? await findEdits(toGate, { root: pair.local, local: scan.entries, remote: remoteById, records, refusals: state.sensitiveRefusals ?? {}, read: readSha256 })
        : undefined;
    const sens = gateSensitiveWrites(toGate, state.sensitiveRefusals ?? {}, remoteById, {
        allow: pair.allowSensitive === true,
        dryRun,
        root: pair.local,
        mode: pair.syncMode,
        records,
        moves,
        edits,
    });
    const { actions, skipped: skippedSensitive } = dropBlockedDownloads(sens.actions, sens.skipped, records);
    // A conflict whose pull was skipped still uploads its local edit, so its
    // record follows that upload like any other.
    const skippedIds = [...new Set(skippedSensitive.filter(s => !s.uploadInstead).map(s => s.remoteId))];
    markWhatSettles(plan.notices, actions);
    if (skippedSensitive.length > 0) {
        debug(`sync: ${skippedSensitive.length} write(s) to sensitive local paths skipped (pair does not allow them)`);
    }

    const extra = {
        unreadable: scan.unreadable, diverged, skippedLocal, newlyIgnored,
        locked: { folders: locked?.folders ?? [], waiting: locked?.waiting ?? 0 },
        localEdits: { paths: plan.localEdits, keepBoth: pair.conflictStrategy === "keep-both" },
        settingsOnDosya: settingsAmong(pair.local, [...remoteById.values()].map(r => r.relPath)),
    };
    const planFailures = [...collisionFailures, ...plan.notices.map(noticeFailure), ...firstTimeFailures(skippedSensitive, pair.id)];

    if (dryRun) {
        return { plan: actions, applied: 0, conflicts: actions.filter(a => a.kind === "conflict").length, failures: planFailures, heldBack, skippedSensitive, ...extra };
    }

    const save = (results: SyncResults | null, permanentFailures: Record<string, PermanentFailure>, sensitiveRefusals: Record<string, SensitiveRefusal>) => {
        if (opts.over?.()) throw new CalledOffError(); // a pair that is gone gets no new record
        const files = buildRecords({ prev: records, scan, remoteById, plan, results, untouched: [...leftOut, ...skippedIds, ...gate.keepIds], notTried });
        rememberBytes(files, remoteById);
        const staying = [
            ...Object.values(files).flatMap(rec => (remoteById.get(rec.remoteId)?.relPath === rec.localPath ? [] : [rec.localPath])),
            ...Object.values(sensitiveRefusals).flatMap(rec => (rec.uploadHeld ? [rec.path] : [])),
        ];
        saveState({
            pairId: pair.id, lastFullSyncAt: nowUnix(), folders: { ...locked?.known, ...moves.remember(staying) }, permanentFailures, sensitiveRefusals, files,
            ...(Object.keys(ignored).length > 0 ? { ignored } : {}),
        });
    };

    // Nothing to do: the usual case for a pair that runs on a schedule.
    if (actions.length === 0) {
        save(null, gate.permanent, sens.carried);
        return { plan: actions, applied: 0, conflicts: 0, failures: planFailures, heldBack, skippedSensitive, ...extra };
    }

    onProgress?.({
        kind: "plan",
        uploads: actions.filter(a => a.kind === "upload-new" || a.kind === "upload-update").length,
        downloads: actions.filter(a => a.kind === "download-new" || a.kind === "download-update" || a.kind === "conflict").length,
        deletes: actions.filter(a => a.kind === "delete-local" || a.kind === "delete-remote").length,
    });

    const result = await applyActions(remote, pair, actions, snap.folders, onProgress, remoteById, records, opts.over);

    onProgress?.({ kind: "finalize" });

    // This cycle's refusals join the carried-forward ones, stamped with the
    // local file's identity so a later local change lifts them.
    const permanent = recordPermanentFailures(gate.permanent, result.results.permanentFailures, scan.entries, nowUnix());

    // This cycle's sensitive refusals join the ones still standing, stamped
    // with the server file's identity.
    const sensitiveRefusals: Record<string, SensitiveRefusal> = { ...sens.carried };
    for (const r of result.results.refusedSensitive) {
        const rf = remoteById.get(r.remoteId);
        if (!rf) continue;
        sensitiveRefusals[r.remoteId] = {
            path: r.path, reason: r.reason,
            remoteUpdatedAt: rf.updatedAt, remoteSize: rf.size, remoteVersion: rf.version, refusedAt: nowUnix(),
            ...(edits?.get(r.remoteId)?.local ? { local: edits.get(r.remoteId)!.local } : {}),
        };
    }
    save(result.results, permanent, sensitiveRefusals);

    return {
        plan: actions, applied: result.applied, conflicts: result.conflicts,
        failures: [...planFailures, ...result.failures], heldBack, skippedSensitive, ...extra,
    };
}
