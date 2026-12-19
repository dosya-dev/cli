import { join, dirname, basename } from "path";
import { mkdirSync, renameSync, rmSync, existsSync, lstatSync, openSync, fstatSync, closeSync, constants as fsConstants } from "fs";
import { stat } from "fs/promises";
import { loadConfig } from "../config";
import { debug } from "../output";
import { SyncRemote, ChangedAfterUploadError, remoteFolderPaths, DEFAULT_SYNC_PARALLEL, UPLOAD_STREAM_THRESHOLD, type UploadItem } from "./remote";
import { resolveRealWithinRoot, landsInExcluded, unsafeLocalPathReason } from "./safe-path";
import { pinDestination, checkPinnedDestination, downloadIntoPinned, renameWithinPinned } from "./pinned-dest";
import { pairExcludes } from "./config";
import { sensitiveSyncPathReason, sensitiveRefusalMessage } from "./sensitive-sync";
import { isPermanentSyncError, PERMANENT_HINT, type RefusedAction } from "./permanent";
import { DELTA_MAX_BYTES } from "./chunker";
import { Semaphore } from "../semaphore";
import { StallTimer } from "../stall";
import { sha256File } from "./hash";
import { pinSource, refuseSource, unpinSource } from "../pinned-source";
import type { RemoteFile, SyncAction, SyncPair, SyncProgressFn } from "./types";
import type { FolderNode } from "../resolver";

/**
 * Clamp a transfer count to the workspace's open-session cap. 0 and null mean
 * no cap (0 is the server's own "unlimited", null an API that does not report
 * it), matching `clampToWorkspaceLimit` in the upload command.
 */
export function clampToSessionCap(requested: number, cap: number | null | undefined): number {
    if (cap === null || cap === undefined || !Number.isFinite(cap) || cap <= 0) return requested;
    return Math.max(1, Math.min(requested, Math.floor(cap)));
}

/** Parse the `sync_parallel` config value, clamped to a sane 1–16. */
function resolveParallel(raw: string | undefined): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) return DEFAULT_SYNC_PARALLEL;
    return Math.min(16, Math.floor(n));
}

/**
 * What actually happened this cycle, with the server's authoritative metadata
 * for every successful transfer. The engine builds the next "last synced"
 * state from this instead of re-scanning + re-fetching a full snapshot.
 */
export interface SyncResults {
    uploadedNew: { relPath: string; fileId: string; name: string; folderId: string | null; size: number; updatedAt: number | null; version: number }[];
    uploadedVersion: { remoteId: string; size: number; updatedAt: number | null; version: number }[];
    /** Successful downloads (incl. keep-both conflict pulls), local side statted post-write. */
    downloaded: { remoteId: string; relPath: string; mtimeMs: number; size: number }[];
    movedLocal: { remoteId: string; fromPath: string; toPath: string }[];
    deletedRemoteIds: string[];
    /** remoteIds whose action failed - their previous state record is carried forward so the action retries. */
    failedRemoteIds: string[];
    /**
     * remoteIds whose upload was skipped by the withheld-subtree guard. They
     * are absent from the snapshot, so the engine cannot rebuild their state
     * records from it - it carries the previous records forward instead. That
     * keeps the file TRACKED, which is what keeps the guard working: an
     * untracked local file is a legitimately new one, and uploading it creates
     * whatever folders it needs.
     */
    skippedWithheldIds: string[];
    /**
     * Uploads and remote deletes the server refused with a 403. Their
     * remoteIds (when they have one) are ALSO in failedRemoteIds, so the
     * record carries forward as usual; the engine records these by path so
     * the same refused action is not planned and logged again every cycle.
     */
    permanentFailures: RefusedAction[];
    /**
     * Writes from the server refused because the local path is sensitive
     * (see ./sensitive-sync.ts). Their remoteIds are ALSO in failedRemoteIds,
     * so any previous record carries forward and no record is made for a file
     * that was never written; the engine remembers these so the refusal is
     * reported once, not every cycle.
     */
    refusedSensitive: { remoteId: string; path: string; reason: string }[];
}

/** One action that did not complete. `path` is the root-relative path it was for. */
export interface SyncFailure {
    action: string;
    error: string;
    path?: string;
    /**
     * Not attempted on purpose, nothing broke: the file is left exactly as it
     * is on both sides until something changes (a name clash the local disk
     * cannot hold, a file the server says it already has). Counts toward a
     * partial run, never a failed one, and is never reported as done.
     */
    pending?: true;
}

export interface ApplyResult {
    applied: number;
    conflicts: number;
    failures: SyncFailure[];
    results: SyncResults;
}

/** The parent path of a root-relative file path ("" for a root-level file). */
function parentOf(relPath: string): string {
    const i = relPath.lastIndexOf("/");
    return i === -1 ? "" : relPath.slice(0, i);
}

/** Insert a " (conflicted copy)" tag before a path's extension. */
export function conflictedCopyName(relPath: string, tag = "conflicted copy"): string {
    const slash = relPath.lastIndexOf("/");
    const dir = slash === -1 ? "" : relPath.slice(0, slash + 1);
    const base = slash === -1 ? relPath : relPath.slice(slash + 1);
    const dot = base.lastIndexOf(".");
    const name = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    return `${dir}${name} (${tag})${ext}`;
}

/** A conflicted-copy path under `root` that doesn't already exist. */
function uniqueConflictPath(root: string, relPath: string): string {
    let candidate = conflictedCopyName(relPath);
    let n = 2;
    while (existsSync(join(root, candidate))) {
        candidate = conflictedCopyName(relPath, `conflicted copy ${n}`);
        n++;
    }
    return join(root, candidate);
}

/**
 * True when the regular file at `full` is not the one a download-update was
 * planned against (see SyncAction `expectLocal`). Nothing there, or something
 * that is not a regular file, is not a mismatch this check handles.
 */
export function localNoLongerMatches(full: string, expect: { size: number; mtimeMs: number }): boolean {
    let st;
    try {
        st = lstatSync(full);
    } catch {
        return false;
    }
    if (!st.isFile()) return false;
    return st.size !== expect.size || st.mtimeMs !== expect.mtimeMs;
}

/**
 * Ensure the remote folder for a root-relative parent path exists, creating any
 * missing segments and caching each `relPath -> id` as it goes.
 */
async function ensureRemoteFolder(
    remote: SyncRemote,
    rootFolderId: string | null,
    cache: Map<string, string>,
    parentPath: string,
): Promise<string | null> {
    if (parentPath === "") return rootFolderId;
    const cached = cache.get(parentPath);
    if (cached) return cached;

    const segments = parentPath.split("/");
    let parentId: string | null = rootFolderId;
    let acc = "";
    for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg;
        const hit = cache.get(acc);
        if (hit) { parentId = hit; continue; }
        const id = await remote.createFolder(seg, parentId);
        cache.set(acc, id);
        parentId = id;
    }
    return parentId;
}

/**
 * Pre-create every remote folder the upload actions need, in ONE batched pass
 * (level by level so each parent is resolved before its children), populating
 * `cache`. This replaces thousands of sequential per-folder POSTs on a first
 * backup (~48 min for 29k folders) with a handful of batch requests (~1s). Any
 * folder the batch can't resolve simply falls back to lazy per-item creation.
 */
async function prewarmFolders(
    remote: SyncRemote,
    rootFolderId: string | null,
    cache: Map<string, string>,
    parentPaths: Set<string>,
): Promise<void> {
    // Every ancestor path that isn't already known, grouped by depth.
    const needed = new Set<string>();
    for (const path of parentPaths) {
        let acc = "";
        for (const seg of path.split("/")) {
            acc = acc ? `${acc}/${seg}` : seg;
            if (!cache.has(acc)) needed.add(acc);
        }
    }
    if (needed.size === 0) return;

    const byDepth = new Map<number, string[]>();
    for (const p of needed) {
        const d = p.split("/").length;
        const list = byDepth.get(d) ?? [];
        list.push(p);
        byDepth.set(d, list);
    }

    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
        const items: { path: string; name: string; parentId: string | null }[] = [];
        for (const p of byDepth.get(depth)!) {
            const slash = p.lastIndexOf("/");
            const parentPath = slash === -1 ? "" : p.slice(0, slash);
            // Skip if the parent didn't resolve (a shallower batch failed) - the
            // lazy path will create it. Root-level folders (parentPath "") use
            // the pair's root folder id.
            if (parentPath !== "" && !cache.has(parentPath)) continue;
            const parentId = parentPath === "" ? rootFolderId : cache.get(parentPath)!;
            items.push({ path: p, name: slash === -1 ? p : p.slice(slash + 1), parentId });
        }
        if (items.length === 0) continue;
        const created = await remote.createFoldersBatch(items.map(it => ({ name: it.name, parentId: it.parentId })));
        for (const it of items) {
            const id = created.get(`${it.parentId ?? "null"}|${it.name}`);
            if (id) cache.set(it.path, id);
        }
    }
}

/**
 * Apply a reconciled action list. Folders are created as needed for uploads;
 * downloads mkdir -p locally and write atomically. Per-action failures are
 * collected rather than aborting the whole cycle.
 */
/** True when `to` exists and is not the same filesystem object as `from`. */
export function occupiedByOtherFile(from: string, to: string): boolean {
    let target;
    try {
        target = lstatSync(to, { bigint: true });
    } catch {
        return false; // nothing there
    }
    try {
        const source = lstatSync(from, { bigint: true });
        return !(source.dev === target.dev && source.ino === target.ino && source.ino !== 0n);
    } catch {
        return true; // the source is gone; do not let a stale move clobber what is there
    }
}

/**
 * Check a finished download against what the listing said the server holds,
 * before it replaces anything: the size always, and the SHA-256 when the
 * server has one. Throws on a mismatch, so the caller drops the temp file and
 * the local file stays as it was. A short or wrong body (a cut connection
 * that still ended cleanly, a cache serving something else) used to be
 * renamed into place and recorded as synced, and no later run repaired it.
 */
export async function verifyDownload(tmpPath: string, expect: { size?: number; contentHash?: string }): Promise<void> {
    const got = (await stat(tmpPath)).size;
    if (typeof expect.size === "number" && got !== expect.size) {
        throw new Error(`download incomplete or wrong: got ${got} bytes, the server lists ${expect.size}. The local file was left unchanged; it is tried again on the next run.`);
    }
    if (expect.contentHash) {
        const h = await sha256File(tmpPath);
        if (h !== expect.contentHash) {
            throw new Error(`download does not match the server's checksum (SHA-256 ${h.slice(0, 12)}..., expected ${expect.contentHash.slice(0, 12)}...). The local file was left unchanged; it is tried again on the next run.`);
        }
    }
}

/**
 * Pin every upload source before the first network call (bounty report
 * 2026-12-18, ct_nlNn; see ../pinned-source.ts). Each path is resolved
 * inside the root with no symlinked component, and the file's device and
 * inode are recorded; every later read must open that same file. A source
 * that fails here is refused for this run, so its upload fails with the
 * reason instead of reading whatever the path points at later.
 */
export function pinUploadSources(root: string, actions: SyncAction[]): string[] {
    const pinned: string[] = [];
    for (const a of actions) {
        if (a.kind !== "upload-new" && a.kind !== "upload-update") continue;
        const full = join(root, a.localPath);
        pinned.push(full);
        try {
            // Open first, then walk the path, then require both to be the
            // same file: a folder swapped and swapped back between the walk
            // and the identity read cannot pin a file from outside the root.
            const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
            let opened;
            try { opened = fstatSync(fd, { bigint: true }); } finally { closeSync(fd); }
            if (!opened.isFile()) {
                refuseSource(full, "it is not a regular file");
                continue;
            }
            const real = resolveRealWithinRoot(root, a.localPath);
            if (!real) {
                refuseSource(full, "a folder in its path is a symbolic link or leads outside the sync folder");
                continue;
            }
            const walked = lstatSync(real, { bigint: true });
            if (!walked.isFile() || walked.dev !== opened.dev || walked.ino !== opened.ino) {
                refuseSource(full, "it changed while it was being checked");
                continue;
            }
            pinSource(full, { dev: opened.dev, ino: opened.ino });
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            refuseSource(full, code === "ELOOP" ? "it is a symbolic link" : (err as Error).message);
        }
    }
    return pinned;
}

export async function applyActions(
    remote: SyncRemote,
    pair: SyncPair,
    actions: SyncAction[],
    folders: FolderNode[],
    onProgress?: SyncProgressFn,
    remoteFiles?: Map<string, RemoteFile>,
): Promise<ApplyResult> {
    const pinned = pinUploadSources(pair.local, actions);
    try {
        return await applyActionsPinned(remote, pair, actions, folders, onProgress, remoteFiles);
    } finally {
        for (const p of pinned) unpinSource(p);
    }
}

async function applyActionsPinned(
    remote: SyncRemote,
    pair: SyncPair,
    actions: SyncAction[],
    folders: FolderNode[],
    onProgress?: SyncProgressFn,
    /** The listing the actions were planned from: sizes and hashes to check downloads against. */
    remoteFiles?: Map<string, RemoteFile>,
): Promise<ApplyResult> {
    const failures: SyncFailure[] = [];
    let applied = 0;
    let conflicts = actions.filter(a => a.kind === "conflict").length;
    const results: SyncResults = {
        uploadedNew: [], uploadedVersion: [], downloaded: [], movedLocal: [],
        deletedRemoteIds: [], failedRemoteIds: [], skippedWithheldIds: [], permanentFailures: [],
        refusedSensitive: [],
    };
    /**
     * Record a failed upload/remote-delete. A 403 is reported with the hint
     * that it will not be retried, and listed for the engine to remember;
     * anything else is an ordinary failure that retries next cycle.
     */
    const fail = (action: string, relPath: string, err: unknown) => {
        const message = (err as Error).message;
        if (isPermanentSyncError(err)) {
            results.permanentFailures.push({ relPath, action, message });
            failures.push({ action: `${action} ${relPath}`, path: relPath, error: `${message} (${PERMANENT_HINT})` });
        } else {
            failures.push({ action: `${action} ${relPath}`, path: relPath, error: message });
        }
    };
    const root = pair.local;
    // The planner's exclude predicate, rebuilt here for the last-moment checks
    // against what is actually on disk (see landsInExcluded).
    const isExcluded = pairExcludes(pair);
    /**
     * Refuse a write from the server onto a sensitive local path, unless the
     * pair opted in. `targets` are the root-relative paths the action would
     * write; each is checked as spelled and as it resolves on disk. Returns
     * true when the action was refused (and recorded as a failure).
     */
    const allowSensitive = pair.allowSensitive === true;
    const refusedAsSensitive = (action: string, reportPath: string, remoteId: string, targets: string[]): boolean => {
        if (allowSensitive) return false;
        for (const target of targets) {
            const why = sensitiveSyncPathReason(root, target);
            if (!why) continue;
            results.failedRemoteIds.push(remoteId);
            results.refusedSensitive.push({ remoteId, path: target, reason: why });
            failures.push({ action: `${action} ${reportPath}`, path: reportPath, error: sensitiveRefusalMessage(target, why, pair.id) });
            return true;
        }
        return false;
    };
    const folderCache = new Map<string, string>(remoteFolderPaths(folders, pair.remoteFolderId));
    const cfg = await loadConfig();
    // Block-level delta upload is opt-in (config `sync_delta`) and capped.
    const deltaEnabled = cfg?.sync_delta === "true";
    // How many transfers run at once. Sequential transfers are latency-bound and
    // crawl on a big push/pull; this is the single biggest throughput lever.
    const parallel = resolveParallel(cfg?.sync_parallel);
    const sem = new Semaphore(parallel);
    // Every large new file and every changed file opens an upload SESSION,
    // and the workspace caps how many one member may hold open at once. The
    // default of 8 parallel transfers against a cap of 5 failed 8 of 20
    // changed files with "You have 5 uploads in progress" (bug report
    // 2026-12-05, issue 9). Sessions get their own pool, clamped to the cap;
    // presigned batch PUTs and downloads open no session and keep `parallel`.
    const hasSessionUploads = actions.some(a => a.kind === "upload-update" || a.kind === "upload-new");
    const sessionCap = hasSessionUploads ? await remote.maxConcurrentUploads() : null;
    const sessionParallel = clampToSessionCap(parallel, sessionCap);
    if (sessionParallel < parallel) debug(`sync: ${sessionParallel} concurrent upload session(s): the workspace allows ${sessionCap}`);
    const sessionSem = new Semaphore(sessionParallel);

    // Running totals for progress. Uploads = new files + changed-file versions;
    // downloads = new/updated pulls + keep-both conflict pulls. Byte totals feed
    // the "1.2 GB / 3.4 GB · rate · ETA" readout; download sizes come from the
    // remote snapshot (on the actions), upload sizes are statted just below.
    const uploadTotal =
        actions.filter(a => a.kind === "upload-new" || a.kind === "upload-update").length;
    const downloadTotal =
        actions.filter(a => a.kind === "download-new" || a.kind === "download-update" || a.kind === "conflict").length;
    let downloadBytesTotal = 0;
    for (const a of actions) {
        if (a.kind === "download-new" || a.kind === "download-update") downloadBytesTotal += a.size ?? 0;
        else if (a.kind === "conflict") downloadBytesTotal += a.remoteSize ?? 0;
    }
    let uploadBytesTotal = 0; // completed once upload sizes are known (below)
    let upDone = 0, downDone = 0, upBytes = 0, downBytes = 0;
    const reportUp = () => onProgress?.({ kind: "upload", done: upDone, total: uploadTotal, bytes: upBytes, totalBytes: uploadBytesTotal });
    const reportDown = () => onProgress?.({ kind: "download", done: downDone, total: downloadTotal, bytes: downBytes, totalBytes: downloadBytesTotal });

    const STAT_BATCH = 256;

    // Pre-create every folder the uploads need in one batched pass (turns a
    // first backup's thousands of folder round-trips into a few). The per-item
    // ensureRemoteFolder calls below then hit the warmed cache. Best-effort:
    // anything the batch misses falls back to lazy creation.
    const uploadParents = new Set<string>();
    for (const a of actions) {
        if (a.kind === "upload-new" || a.kind === "upload-update") {
            // A vanished-remote upload must never cause a folder to be
            // created, here or in the lazy path below - prewarming its parent
            // would rebuild the very subtree the guard exists to protect.
            if (a.kind === "upload-new" && a.remoteVanished) continue;
            const p = parentOf(a.relPath);
            if (p) uploadParents.add(p);
        }
    }
    if (uploadParents.size > 0) {
        try { await prewarmFolders(remote, pair.remoteFolderId, folderCache, uploadParents); }
        catch (err) { debug(`sync: folder prewarm failed (${(err as Error).message}); falling back to lazy create`); }
    }

    // 1) New uploads - resolve parent folders serially (so idempotent folder
    //    creation can't race the shared cache), then stat files in bounded-
    //    parallel batches. A 100k-file first backup must not block the event
    //    loop on a synchronous statSync loop before uploads even start.
    const prepared: { relPath: string; full: string; name: string; folderId: string | null }[] = [];
    for (const a of actions) {
        if (a.kind !== "upload-new") continue;
        const parentPath = parentOf(a.relPath);

        // Fail closed for a file whose remote record vanished: resolve its
        // folder from what the snapshot actually showed, never by creating it.
        // A missing folder here means the whole subtree is gone from the
        // listing, and the two causes - really deleted, or access withdrawn
        // (hidden / permission-restricted / locked) - are indistinguishable.
        // Creating it would re-materialise a withheld subtree as fresh,
        // unrestricted folders and put the content back inside, undoing the
        // very protection that removed it. Skipping costs one file its upload
        // until access is restored or the user moves it; guessing wrong costs
        // the workspace its access controls.
        if (a.remoteVanished) {
            const folderId = parentPath === "" ? pair.remoteFolderId : folderCache.get(parentPath) ?? null;
            if (parentPath !== "" && folderId === null) {
                if (a.remoteId) results.skippedWithheldIds.push(a.remoteId);
                failures.push({
                    action: `upload-new ${a.relPath}`,
                    path: a.relPath,
                    error: `skipped: this file was synced before, but neither it nor its folder "${parentPath}" is in the workspace listing any more. `
                        + `Uploading would re-create that folder as a new, unrestricted one, so the local file was left untouched and nothing was written to the server. `
                        + `If the folder was hidden, locked or its access revoked, ask the workspace owner; if it was really deleted, move the file to another folder to upload it.`,
                });
                debug(`sync: withheld-subtree guard skipped upload of ${a.relPath} (parent "${parentPath}" not in snapshot)`);
                continue;
            }
            prepared.push({ relPath: a.relPath, full: join(root, a.localPath), name: basename(a.relPath), folderId });
            continue;
        }

        try {
            const folderId = await ensureRemoteFolder(remote, pair.remoteFolderId, folderCache, parentPath);
            prepared.push({ relPath: a.relPath, full: join(root, a.localPath), name: basename(a.relPath), folderId });
        } catch (err) {
            fail("upload-new", a.relPath, err);
        }
    }
    const uploadItems: UploadItem[] = [];
    for (let i = 0; i < prepared.length; i += STAT_BATCH) {
        await Promise.all(prepared.slice(i, i + STAT_BATCH).map(async p => {
            try {
                const size = (await stat(p.full)).size;
                uploadItems.push({ relPath: p.relPath, name: p.name, size, folderId: p.folderId, localPath: p.full });
            } catch (err) {
                failures.push({ action: `upload-new ${p.relPath}`, path: p.relPath, error: (err as Error).message });
            }
        }));
    }
    // Now that upload sizes are known, finalise the upload byte total (new files
    // + changed files, statted in parallel too) so the ETA is stable from the
    // first event. A file that fails to stat here is still handled in loop 2.
    uploadBytesTotal = uploadItems.reduce((sum, i) => sum + i.size, 0);
    const updateActions = actions.filter(a => a.kind === "upload-update") as Extract<SyncAction, { kind: "upload-new" | "upload-update" }>[];
    for (let i = 0; i < updateActions.length; i += STAT_BATCH) {
        const sizes = await Promise.all(updateActions.slice(i, i + STAT_BATCH).map(a =>
            stat(join(root, a.localPath)).then(s => s.size).catch(() => 0)));
        for (const s of sizes) uploadBytesTotal += s;
    }
    // Partition by size: small files take the fast presigned batch path
    // (buffered, but bounded); large files stream via upload/init (multipart +
    // resume) so we never buffer a big file into RAM or lose progress mid-file.
    const smallNew = uploadItems.filter(i => i.size <= UPLOAD_STREAM_THRESHOLD);
    const largeNew = uploadItems.filter(i => i.size > UPLOAD_STREAM_THRESHOLD);

    // The tracked id behind each new upload, when it has one: a file whose
    // remote record vanished from the listing. Its failure must keep the
    // record (results.failedRemoteIds), or the next run deletes the local
    // copy as "deleted on the server". See buildStateFromResults.
    const trackedIdByRel = new Map<string, string>();
    for (const a of actions) if (a.kind === "upload-new" && a.remoteId) trackedIdByRel.set(a.relPath, a.remoteId);
    const failNew = (relPath: string, err: Error) => {
        const id = trackedIdByRel.get(relPath);
        if (id) results.failedRemoteIds.push(id);
        fail("upload-new", relPath, err);
    };

    if (smallNew.length > 0) {
        try {
            // Each PUT bumps the running upload count + bytes so a big first push
            // shows live movement and a byte-based ETA, not one summary at the end.
            // Per-file failures are collected (not fatal) so one bad file in /var
            // doesn't abort the whole backup - it just retries next cycle.
            const r = await remote.uploadNew(smallNew, {
                concurrency: parallel,
                onProgress: (done, bytes) => { upDone = done; upBytes += bytes; reportUp(); },
                onError: (relPath, err) => failNew(relPath, err),
                // The server already holds a file of this name and size here.
                // For a brand-new local file that is a match, and the next run
                // pairs the two. For a tracked file it means the listing this
                // run planned from did not show the server copy, so nothing
                // was uploaded: say so instead of reporting a clean run.
                onSkip: (relPath) => {
                    if (trackedIdByRel.has(relPath)) {
                        failNew(relPath, new Error("not uploaded: the server already has a file with this name and size here. It is compared again on the next run."));
                    } else {
                        // Not uploaded, so not "done": a name and size match is
                        // not proof of the same content. The next run lists the
                        // server copy and pairs the two by checksum, or plans
                        // the conflict if they differ.
                        failures.push({
                            action: `upload-new ${relPath}`, path: relPath, pending: true,
                            error: "not uploaded: the server already has a file with this name and size here. It is compared with this file on the next run.",
                        });
                    }
                },
            });
            applied += r.committed;
            results.uploadedNew.push(...r.files);
            debug(`sync: uploaded ${r.committed} new file(s)`);
        } catch (err) {
            // A refused manifest refuses every file in it (the role may not
            // upload here at all), so each path is recorded, not just the batch.
            if (isPermanentSyncError(err)) {
                for (const item of smallNew) failNew(item.relPath, err as Error);
            } else {
                for (const item of smallNew) {
                    const id = trackedIdByRel.get(item.relPath);
                    if (id) results.failedRemoteIds.push(id);
                }
                // One line per file, not one for the batch: a script reading
                // --json must be able to tell which files did not make it.
                for (const item of smallNew) {
                    failures.push({ action: `upload-new ${item.relPath}`, path: item.relPath, error: (err as Error).message });
                }
            }
        }
    }
    // Large new files: stream each via upload/init, bounded by the same pool.
    await Promise.all(largeNew.map(item => sessionSem.run(async () => {
        try {
            const mime = Bun.file(item.localPath).type || "application/octet-stream";
            const up = await remote.uploadViaInit(item.localPath, item.name, item.size, mime, item.folderId, null);
            results.uploadedNew.push({ relPath: item.relPath, fileId: up.fileId, name: item.name, folderId: item.folderId, size: up.size, updatedAt: up.updatedAt, version: up.version });
            applied++;
            upDone++; upBytes += item.size; reportUp();
        } catch (err) {
            // The server took the file, but it changed while it was sent.
            // Track the server copy (so the next run uploads the change as a
            // version of it, not as a clash with an untracked twin) and
            // report the file as not synced.
            // Not failNew: the tracked id it would keep is superseded by the
            // new file's, and keeping both would pair one local file twice.
            if (err instanceof ChangedAfterUploadError) {
                const up = err.result;
                results.uploadedNew.push({ relPath: item.relPath, fileId: up.fileId, name: item.name, folderId: item.folderId, size: up.size, updatedAt: up.updatedAt, version: up.version });
                fail("upload-new", item.relPath, err);
                return;
            }
            failNew(item.relPath, err as Error);
        }
    })));

    // 2) Version uploads for changed files (delta when enabled + under the cap).
    //    Resolve folders/sizes serially (avoids concurrent folder-create races),
    //    then transfer concurrently.
    const updates: { relPath: string; full: string; size: number; mime: string; name: string; remoteId: string; folderId: string | null }[] = [];
    for (const a of actions) {
        if (a.kind !== "upload-update") continue;
        try {
            const full = join(root, a.localPath);
            const size = (await stat(full)).size;
            const mime = Bun.file(full).type || "application/octet-stream";
            const name = basename(a.relPath);
            const folderId = await ensureRemoteFolder(remote, pair.remoteFolderId, folderCache, parentOf(a.relPath));
            updates.push({ relPath: a.relPath, full, size, mime, name, remoteId: a.remoteId!, folderId });
        } catch (err) {
            fail("upload-update", a.relPath, err);
        }
    }
    await Promise.all(updates.map(u => sessionSem.run(async () => {
        try {
            const up = (deltaEnabled && u.size > 0 && u.size <= DELTA_MAX_BYTES)
                ? await remote.uploadDelta(u.full, u.name, u.size, u.mime, u.remoteId, u.folderId)
                : await remote.uploadVersion(u.full, u.name, u.size, u.mime, u.remoteId, u.folderId);
            results.uploadedVersion.push({ remoteId: u.remoteId, size: up.size, updatedAt: up.updatedAt, version: up.version });
            applied++;
            upDone++; upBytes += u.size; reportUp();
        } catch (err) {
            if (err instanceof ChangedAfterUploadError) {
                // A version landed, but the file changed while it was sent.
                // Record the server's new version against the scan's local
                // identity: the next run sees the local change and uploads
                // it, where carrying the old record forward would read as
                // "both sides changed" and could conflict with our own upload.
                const up = err.result;
                results.uploadedVersion.push({ remoteId: u.remoteId, size: up.size, updatedAt: up.updatedAt, version: up.version });
            } else {
                results.failedRemoteIds.push(u.remoteId);
            }
            fail("upload-update", u.relPath, err);
        }
    })));

    // 3) Downloads (new + updated).
    const downloads = actions.filter(a => a.kind === "download-new" || a.kind === "download-update") as Extract<SyncAction, { kind: "download-new" | "download-update" }>[];
    if (downloads.length > 0) {
        try {
            const urls = await remote.downloadUrls(downloads.map(a => a.remoteId));
            const byId = new Map(urls.map(u => [u.fileId, u]));
            await Promise.all(downloads.map(a => sem.run(async () => {
                const full = resolveRealWithinRoot(root, a.localPath);
                if (!full) {
                    results.failedRemoteIds.push(a.remoteId);
                    failures.push({ action: `download ${a.relPath}`, path: a.relPath, error: `refused: ${unsafeLocalPathReason(a.localPath)} (${a.localPath})` });
                    return;
                }
                // A download-new is planned only for a path the local scan did
                // not see. If something is there anyway, it is a file the user
                // excluded from sync, or (on a case-insensitive filesystem) a
                // local file whose name differs only by case. Either way it is
                // not ours to replace - refuse instead of renaming over it.
                if (a.kind === "download-new" && existsSync(full)) {
                    results.failedRemoteIds.push(a.remoteId);
                    failures.push({ action: `download ${a.relPath}`, path: a.relPath, error: `refused: a local file already exists at ${a.localPath} and is not part of this sync (ignored or differs only by case)` });
                    return;
                }
                // The excludes only ever saw the remote's spelling of the path.
                // Resolve the folder it would really land in and match that:
                // `GIT~1`, `.GIT`, or a Unicode lookalike of `.git` all resolve
                // to the real `.git` on a filesystem that aliases them.
                if (landsInExcluded(root, a.localPath, isExcluded)) {
                    results.failedRemoteIds.push(a.remoteId);
                    failures.push({ action: `download ${a.relPath}`, path: a.relPath, error: `refused: ${a.localPath} resolves to an excluded local path` });
                    return;
                }
                // A name that runs code or grants access when something reads
                // it (.ssh/authorized_keys, .bashrc, .vscode/tasks.json) is
                // written only for a pair that opted in.
                if (refusedAsSensitive("download", a.relPath, a.remoteId, a.localPath === a.relPath ? [a.relPath] : [a.relPath, a.localPath])) return;
                let tmp: string | null = null;
                // Abort only a transfer that stopped, never a slow one (see ../stall.ts).
                const stall = new StallTimer();
                try {
                    const u = byId.get(a.remoteId);
                    if (!u) throw new Error("no download url returned");
                    // Pin the destination folder before the fetch (see
                    // pinned-dest.ts): a folder swapped for a symlink while
                    // the body streams fails this file instead of writing
                    // through the link to somewhere outside the root.
                    const pin = pinDestination(root, full);
                    const res = await fetch(u.url, { signal: stall.signal });
                    if (!res.ok) throw new Error(`download HTTP ${res.status}`);
                    // Stream into a fresh exclusive temp file: an existing file
                    // or symlink at the temp name is never truncated or written
                    // through. The body is read by one reader only (no Bun.write
                    // on the same response, which hangs once res.body is touched).
                    tmp = await downloadIntoPinned(res, pin, () => stall.touch());
                    stall.clear();
                    const rf = remoteFiles?.get(a.remoteId);
                    await verifyDownload(tmp, { size: rf?.size ?? a.size, contentHash: rf?.contentHash });
                    checkPinnedDestination(pin);
                    // The no-clobber check again, on the folder that was
                    // pinned: a file that appeared during the fetch is not ours.
                    if (a.kind === "download-new" && existsSync(pin.target)) {
                        throw new Error(`refused: a local file appeared at ${a.localPath} during the download and is not part of this sync`);
                    }
                    // An update replaces only the file it was planned for.
                    // Anything else now at the path (edited since the scan,
                    // or a different file altogether) is kept as a
                    // conflicted copy, never written over.
                    if (a.kind === "download-update" && a.expectLocal && localNoLongerMatches(pin.target, a.expectLocal)) {
                        renameWithinPinned(pin, pin.target, join(pin.dir, basename(uniqueConflictPath(root, a.localPath))));
                        conflicts++;
                        debug(`sync: ${a.localPath} is not the file the plan saw; kept it as a conflicted copy`);
                    }
                    renameWithinPinned(pin, tmp);
                    tmp = null;
                    const st = await stat(pin.target); // local truth for the state record
                    results.downloaded.push({ remoteId: a.remoteId, relPath: a.relPath, mtimeMs: st.mtimeMs, size: st.size });
                    applied++;
                    downDone++; downBytes += a.size ?? u.size ?? 0; reportDown();
                } catch (err) {
                    stall.clear();
                    // Don't leak a half-written temp file on failure.
                    if (tmp) try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
                    results.failedRemoteIds.push(a.remoteId);
                    failures.push({ action: `download ${a.relPath}`, path: a.relPath, error: (err as Error).message });
                }
            })));
        } catch (err) {
            for (const a of downloads) results.failedRemoteIds.push(a.remoteId);
            for (const a of downloads) failures.push({ action: `download ${a.relPath}`, path: a.relPath, error: (err as Error).message });
        }
    }

    // 3b) Conflicts (keep-both): preserve the local copy under a new name, then
    //     pull the remote version to the original path. Both survive, and the
    //     conflicted copy uploads on the next cycle - nothing is frozen or lost.
    const conflictActions = actions.filter(a => a.kind === "conflict") as Extract<SyncAction, { kind: "conflict" }>[];
    if (conflictActions.length > 0) {
        const pull: { remoteId: string; relPath: string; size?: number }[] = [];
        for (const a of conflictActions) {
            // The local copy to keep. Usually the conflicting path itself; for
            // a file the server renamed while it was edited here, the old path.
            const keepPath = a.localPath ?? a.relPath;
            try {
                const orig = resolveRealWithinRoot(root, keepPath);
                if (!orig) {
                    results.failedRemoteIds.push(a.remoteId);
                    failures.push({ action: `conflict ${a.relPath}`, path: a.relPath, error: `refused: ${unsafeLocalPathReason(keepPath)} (${keepPath})` });
                    continue;
                }
                // Checked before the local copy is renamed aside: a refused
                // pull must leave the local file exactly where it is.
                if (refusedAsSensitive("conflict", a.relPath, a.remoteId, [a.relPath])) continue;
                if (existsSync(orig)) {
                    renameSync(orig, uniqueConflictPath(root, keepPath));
                }
                pull.push({ remoteId: a.remoteId, relPath: a.relPath, size: a.remoteSize });
            } catch (err) {
                results.failedRemoteIds.push(a.remoteId);
                failures.push({ action: `conflict ${a.relPath}`, path: a.relPath, error: (err as Error).message });
            }
        }
        try {
            const urls = await remote.downloadUrls(pull.map(p => p.remoteId));
            const byId = new Map(urls.map(u => [u.fileId, u]));
            await Promise.all(pull.map(p => sem.run(async () => {
                const full = resolveRealWithinRoot(root, p.relPath);
                if (!full) {
                    results.failedRemoteIds.push(p.remoteId);
                    failures.push({ action: `conflict-download ${p.relPath}`, path: p.relPath, error: `refused: ${unsafeLocalPathReason(p.relPath)} (${p.relPath})` });
                    return;
                }
                if (landsInExcluded(root, p.relPath, isExcluded)) {
                    results.failedRemoteIds.push(p.remoteId);
                    failures.push({ action: `conflict-download ${p.relPath}`, path: p.relPath, error: `refused: ${p.relPath} resolves to an excluded local path` });
                    return;
                }
                let tmp: string | null = null;
                const stall = new StallTimer();
                try {
                    const u = byId.get(p.remoteId);
                    if (!u) throw new Error("no download url returned");
                    // Pinned like the downloads above (see pinned-dest.ts).
                    const pin = pinDestination(root, full);
                    const res = await fetch(u.url, { signal: stall.signal });
                    if (!res.ok) throw new Error(`download HTTP ${res.status}`);
                    tmp = await downloadIntoPinned(res, pin, () => stall.touch());
                    stall.clear();
                    const rf = remoteFiles?.get(p.remoteId);
                    await verifyDownload(tmp, { size: rf?.size ?? p.size, contentHash: rf?.contentHash });
                    renameWithinPinned(pin, tmp);
                    tmp = null;
                    const st = await stat(pin.target);
                    results.downloaded.push({ remoteId: p.remoteId, relPath: p.relPath, mtimeMs: st.mtimeMs, size: st.size });
                    applied++;
                    downDone++; downBytes += p.size ?? u.size ?? 0; reportDown();
                } catch (err) {
                    stall.clear();
                    if (tmp) try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
                    results.failedRemoteIds.push(p.remoteId);
                    failures.push({ action: `conflict-download ${p.relPath}`, path: p.relPath, error: (err as Error).message });
                }
            })));
        } catch (err) {
            for (const p of pull) results.failedRemoteIds.push(p.remoteId);
            for (const p of pull) failures.push({ action: `conflict-download ${p.relPath}`, path: p.relPath, error: (err as Error).message });
        }
    }

    // 4) Local moves to match a remote rename/move.
    //    A move that goes with a content transfer for the same file is only
    //    half of one change. When the transfer failed, moving anyway put the
    //    old content under the new name, and since the local path then
    //    matched the server's, no later run noticed that the content was
    //    never fetched (or the local edit never uploaded). Both halves are
    //    left for the next run, which plans them again from the old record.
    const transferFailed = new Set(results.failedRemoteIds);
    for (const a of actions) {
        if (a.kind !== "move-local") continue;
        if (transferFailed.has(a.remoteId)) {
            debug(`sync: not moving ${a.fromPath} -> ${a.toPath}: its content transfer failed this run`);
            continue;
        }
        try {
            const to = resolveRealWithinRoot(root, a.toPath);
            const from = resolveRealWithinRoot(root, a.fromPath);
            if (!to || !from) {
                results.failedRemoteIds.push(a.remoteId);
                const bad = !from ? a.fromPath : a.toPath;
                failures.push({ action: `move-local ${a.fromPath}`, path: a.fromPath, error: `refused: ${unsafeLocalPathReason(bad)} (${bad})` });
                continue;
            }
            // Same last-moment check as download-new: whatever spelling the
            // remote rename used, the destination's real on-disk location
            // must not be an excluded or protected path.
            if (landsInExcluded(root, a.toPath, isExcluded)) {
                results.failedRemoteIds.push(a.remoteId);
                failures.push({ action: `move-local ${a.fromPath}`, path: a.fromPath, error: `refused: ${a.toPath} resolves to an excluded local path` });
                continue;
            }
            // A server rename must not move a local file onto a sensitive
            // name either: `notes.txt` renamed to `.bashrc` is the same plant.
            if (refusedAsSensitive("move-local", a.fromPath, a.remoteId, [a.toPath])) continue;
            // Never rename over a different file. The planner only checks its
            // own scan, which leaves out ignored files and compares paths by
            // exact case, so a remote rename to `SECRET.TXT` reached here with
            // an ignored `secret.txt` on disk and renameSync replaced it
            // (bounty 2026-11-07). A case-only rename of the file itself is
            // the same inode on a case-folding filesystem and is allowed.
            if (occupiedByOtherFile(from, to)) {
                results.failedRemoteIds.push(a.remoteId);
                failures.push({ action: `move-local ${a.fromPath}`, path: a.fromPath, error: `refused: ${a.toPath} already exists locally` });
                continue;
            }
            mkdirSync(dirname(to), { recursive: true });
            renameSync(from, to);
            results.movedLocal.push({ remoteId: a.remoteId, fromPath: a.fromPath, toPath: a.toPath });
            applied++;
        } catch (err) {
            results.failedRemoteIds.push(a.remoteId);
            failures.push({ action: `move-local ${a.fromPath}`, path: a.fromPath, error: (err as Error).message });
        }
    }

    // 5) Local deletions.
    for (const a of actions) {
        if (a.kind !== "delete-local") continue;
        try {
            const target = resolveRealWithinRoot(root, a.localPath);
            if (!target) {
                results.failedRemoteIds.push(a.remoteId);
                failures.push({ action: `delete-local ${a.localPath}`, path: a.localPath, error: `refused: ${unsafeLocalPathReason(a.localPath)} (${a.localPath})` });
                continue;
            }
            rmSync(target, { force: true });
            applied++;
        } catch (err) {
            results.failedRemoteIds.push(a.remoteId);
            failures.push({ action: `delete-local ${a.localPath}`, path: a.localPath, error: (err as Error).message });
        }
    }

    // 6) Remote deletions.
    for (const a of actions) {
        if (a.kind !== "delete-remote") continue;
        try {
            await remote.deleteFile(a.remoteId);
            results.deletedRemoteIds.push(a.remoteId);
            applied++;
        } catch (err) {
            results.failedRemoteIds.push(a.remoteId);
            fail("delete-remote", a.relPath, err);
        }
    }

    return { applied, conflicts, failures, results };
}
