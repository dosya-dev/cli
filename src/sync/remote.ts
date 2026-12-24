import { statSync } from "fs";
import { DosyaClient, apiErrorCode, isUploadSlotLimit, isVersionConflict, VERSION_CONFLICT } from "../client";
import { getLongTimeout } from "../runtime";
import {
    uploadMultipart, UploadSessionMismatchError, UploadSessionGoneError, loadUploadSession, saveUploadSession, removeUploadSession, makeSidecar, type ResumableInfo,
    SHA256_HEADER, fileIdentity, identityChange, isChangeTimeOnly, FileChangedDuringUploadError,
    abandonDiscardedSession, type DiscardedUploadSession, type FileIdentity, type UploadDestination, type UploadedFile,
} from "../multipart";
import { sendInOneRequest, ONE_REQUEST_MAX_BYTES } from "../one-request";
import { readWhole, HASH_MISMATCH } from "../upload-guard";
import { sha256File } from "./hash";
import { Semaphore } from "../semaphore";
import { chunkFile, chunkBytesHash, type Chunk } from "./chunker";
import type { FolderNode } from "../resolver";
import type { RemoteFile } from "./types";
import { isSafeRelPath } from "./safe-path";
import { debug } from "../output";
import { ApiError } from "../errors";
import { sourceFile } from "../pinned-source";

/** Default concurrent transfers for sync (tunable via config `sync_parallel`). */
export const DEFAULT_SYNC_PARALLEL = 8;

/**
 * New files at or below this size take the fast presigned batch path (buffered,
 * but memory stays bounded at threshold × concurrency). Larger files stream via
 * `upload/init` - multipart + cross-run resume above the server's threshold, a
 * single streamed PUT below it - so we never buffer a big file into RAM and a
 * mid-file failure resumes instead of restarting. A changed file has a bound of
 * its own, the same today: up to ONE_REQUEST_MAX_BYTES it goes up buffered in
 * one request.
 */
export const UPLOAD_STREAM_THRESHOLD = 8 * 1024 * 1024; // 8 MiB

export interface UploadNewOpts {
    /** Fires after each successful PUT with the running count and file size. */
    onProgress?: (done: number, bytes: number) => void;
    /**
     * Fires when a single file fails to upload (the batch still continues):
     * a failed PUT, or a file the server refused at the manifest or commit.
     * Keyed by the item's relPath, so the caller can tie it back to its action.
     */
    onError?: (relPath: string, err: Error) => void;
    /**
     * Fires for a file the manifest skipped because the destination folder
     * already holds a file with the same name and size. Nothing was uploaded.
     */
    onSkip?: (relPath: string) => void;
    /** Max concurrent PUTs (default {@link DEFAULT_SYNC_PARALLEL}). */
    concurrency?: number;
}

/**
 * Outcome of one transfer, carrying the server's authoritative row metadata so
 * the engine can build sync state from results instead of re-fetching a full
 * snapshot after every cycle. `updatedAt` is null when the server predates the
 * timestamp fields - the engine then takes it from the next listing.
 */
export interface UploadResult {
    fileId: string;
    version: number;
    updatedAt: number | null;
    size: number;
}

/** A successfully committed new file (batch path), with its server metadata. */
export interface UploadedNewFile {
    relPath: string;
    fileId: string;
    name: string;
    folderId: string | null;
    size: number;
    updatedAt: number | null;
    version: number;
}

const SYNC_HEADER = { "X-Dosya-Sync": "1" };

/** Back-off while every upload slot is taken (about 75 s in all). */
export const SLOT_WAIT_DELAYS = [2000, 4000, 8000, 15000, 15000, 30000];

interface SnapshotFile {
    id: string;
    name: string;
    size_bytes: number;
    mime_type: string | null;
    folder_id: string | null;
    updated_at: number;
    current_version: number;
    /** Only with `hashes: true`: SHA-256 of the current bytes, null until computed. */
    content_hash?: string | null;
    hash_status?: string;
    /** Only with `hashes: true`: no hash yet, but one is expected soon. Absent on older servers. */
    hash_pending?: boolean;
}

interface SnapshotResponse {
    ok: boolean;
    files: SnapshotFile[];
    folders: FolderNode[];
    nextCursor: string | null;
    hasMore: boolean;
    /** First page only, and only when there are any: see ./locked-folders.ts. */
    withheld_folder_ids?: string[];
}

/** New-file upload item, with its remote parent folder already resolved. */
export interface UploadItem {
    relPath: string;
    name: string;
    size: number;
    folderId: string | null;
    localPath: string;
}

/** Build a `folderId -> path (relative to rootFolderId)` resolver; null = outside the root subtree. */
export function makePathOf(folders: FolderNode[], rootFolderId: string | null): (folderId: string | null) => string | null {
    const byId = new Map(folders.map(f => [f.id, f]));
    const cache = new Map<string | null, string | null>();
    function pathOf(folderId: string | null): string | null {
        if (folderId === rootFolderId) return "";
        if (folderId === null) return rootFolderId === null ? "" : null;
        if (cache.has(folderId)) return cache.get(folderId)!;
        const f = byId.get(folderId);
        if (!f) { cache.set(folderId, null); return null; }
        const parent = pathOf(f.parent_id);
        const p = parent === null ? null : parent === "" ? f.name : `${parent}/${f.name}`;
        cache.set(folderId, p);
        return p;
    }
    return pathOf;
}

/**
 * Resolve remote files' paths relative to the pair's remote root folder.
 * Files outside that subtree are dropped. `onUnsafe` hears about those in it
 * whose name can be saved nowhere.
 */
export function buildRemotePaths(
    files: SnapshotFile[],
    folders: FolderNode[],
    rootFolderId: string | null,
    onUnsafe?: (relPath: string) => void,
): Map<string, RemoteFile> {
    const pathOf = makePathOf(folders, rootFolderId);
    const out = new Map<string, RemoteFile>();
    for (const file of files) {
        const parentPath = pathOf(file.folder_id);
        if (parentPath === null) continue; // not under the pair's root
        const relPath = parentPath === "" ? file.name : `${parentPath}/${file.name}`;
        // Quarantine a snapshot record whose resolved path is not a safe
        // root-relative path (a hostile ".."/separator/control-char name). Left
        // in, it would persist into sync state and reach a filesystem sink that
        // escapes the sync root. See safe-path.ts.
        if (!isSafeRelPath(relPath)) {
            debug(`sync: dropping remote file ${file.id} with unsafe path ${JSON.stringify(relPath)}`);
            onUnsafe?.(relPath);
            continue;
        }
        out.set(file.id, {
            id: file.id,
            name: file.name,
            folderId: file.folder_id,
            size: file.size_bytes,
            updatedAt: file.updated_at,
            version: file.current_version,
            relPath,
            ...(isSha256(file.content_hash) ? { contentHash: file.content_hash } : file.hash_pending === true ? { hashPending: true } : {}),
        });
    }
    return out;
}

/** True for a lowercase-hex SHA-256 digest, the format files.content_hash uses. */
export function isSha256(v: unknown): v is string {
    return typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
}

/**
 * Whether a file whose identity moved from `before` to `after` still holds
 * the bytes whose SHA-256 is `sha256`: null when it does, otherwise why not.
 * The rule multipart uploads follow: any change of size, modification time
 * or inode is a change; when only the change time moved (an extended
 * attribute, a permission flip - or a same-size rewrite whose modification
 * time was put back), the file is read again and its bytes decide. `digest`
 * is how `sha256` was made, when it is not the checksum of the whole file.
 */
export async function contentStillMatches(
    localPath: string, before: FileIdentity, after: FileIdentity, sha256: string, digest: (path: string) => Promise<string> = sha256File,
): Promise<string | null> {
    const change = identityChange(before, after);
    if (!change || !isChangeTimeOnly(before, after)) return change;
    debug(`${localPath}: only the change time moved during the upload; comparing its contents with what was sent`);
    let again: string;
    try {
        again = await digest(localPath);
    } catch (err) {
        return `${change}, and it could not be read again (${(err as Error).message})`;
    }
    if (identityChange(after, fileIdentity(localPath))) return "it changed again while it was being checked";
    return again === sha256 ? null : "its contents changed";
}

/** One checksum for a list of blocks: it is another one as soon as a byte of the file is. */
const blocksDigest = (blocks: Chunk[]): string =>
    new Bun.CryptoHasher("sha256").update(blocks.map(c => `${c.hash}:${c.size}`).join("\n")).digest("hex");

/** Most files sent in one manifest/commit round. */
export const COMMIT_BATCH_FILES = 1000;
/**
 * Most bytes sent in one manifest/commit round. The server reads small
 * objects back at commit to check their SHA-256 and does so for a bounded
 * number of bytes per request; rounds of this size stay inside that bound,
 * and an interrupted push loses at most one round's uploads.
 */
export const COMMIT_BATCH_BYTES = 512 * 1024 * 1024;

/** Split new-file uploads into manifest/commit rounds, in order, by count and by bytes. */
export function commitBatches<T extends { size: number }>(items: T[]): T[][] {
    const out: T[][] = [];
    let cur: T[] = [];
    let bytes = 0;
    for (const item of items) {
        if (cur.length > 0 && (cur.length >= COMMIT_BATCH_FILES || bytes + item.size > COMMIT_BATCH_BYTES)) {
            out.push(cur);
            cur = [];
            bytes = 0;
        }
        cur.push(item);
        bytes += item.size;
    }
    if (cur.length > 0) out.push(cur);
    return out;
}

/** Map of `relPath -> folderId` for every folder under the pair's root. */
export function remoteFolderPaths(folders: FolderNode[], rootFolderId: string | null): Map<string, string> {
    const pathOf = makePathOf(folders, rootFolderId);
    const out = new Map<string, string>();
    for (const f of folders) {
        const p = pathOf(f.id);
        if (p !== null && p !== "" && isSafeRelPath(p)) out.set(p, f.id);
    }
    return out;
}

/**
 * A single-PUT upload the server accepted, but the local file changed while
 * (or right after) it was sent. The server holds a version, so `result` is
 * kept for the state; the action still fails, so the run does not report the
 * file as synced, and the next run uploads the file as it now is.
 */
export class ChangedAfterUploadError extends FileChangedDuringUploadError {
    constructor(filePath: string, what: string, readonly result: UploadResult) {
        super(filePath, what);
        this.name = "ChangedAfterUploadError";
        this.message = `${filePath} changed while it was being uploaded (${what}). The copy sent may not match the file; it is uploaded again on the next run.`;
    }
}

/**
 * The server measured other bytes than the digest declared: the file changed
 * between hashing and sending. Nothing was stored.
 */
function refusedByChecksum(localPath: string): FileChangedDuringUploadError {
    return new FileChangedDuringUploadError(localPath, "its content no longer matches the checksum taken before sending");
}

export class SyncRemote {
    private region?: string;

    constructor(private client: DosyaClient, public readonly workspaceId: string) {}

    private async req<T>(path: string, opts: { method: string; body?: unknown } = { method: "GET" }): Promise<T> {
        const res = await this.client.request<T>(path, { ...opts, headers: SYNC_HEADER });
        if (!res.ok) {
            const e = res.data as unknown as { error?: string };
            // An ApiError, not a bare Error: the status and the server's
            // machine code are what tell "wait for an upload slot" apart from
            // a refusal (see initWithSlotWait). Read the way every other
            // command reads it (`error_code`, else `code`).
            throw new ApiError(e?.error ?? `HTTP ${res.status} for ${path}`, res.status, apiErrorCode(res.data));
        }
        return res.data;
    }

    /**
     * How many upload sessions this member may hold open at once, or null when
     * there is no cap or it cannot be read. Failing open is deliberate, as in
     * the upload command: this only moves a refusal earlier.
     */
    async maxConcurrentUploads(): Promise<number | null> {
        try {
            const d = await this.req<{ max_concurrent_uploads?: number | null }>(
                `/api/workspaces/${encodeURIComponent(this.workspaceId)}/upload-limits`, { method: "GET" },
            );
            const n = d.max_concurrent_uploads;
            return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
        } catch (err) {
            debug(`sync: upload-limits unavailable (${(err as Error).message})`);
            return null;
        }
    }

    /**
     * POST /api/upload/init, waiting for a free slot when the workspace's
     * concurrent-upload cap is reached. The executor already keeps its own
     * sessions under the cap; this covers sessions held by another client of
     * the same member (a desktop app, a second CLI run).
     */
    private async initWithSlotWait<T>(body: Record<string, unknown>, name: string): Promise<T> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.req<T>("/api/upload/init", { method: "POST", body });
            } catch (err) {
                if (!isUploadSlotLimit(err) || attempt >= SLOT_WAIT_DELAYS.length) throw err;
                debug(`sync: no upload slot for ${name}; waiting ${SLOT_WAIT_DELAYS[attempt]}ms`);
                await Bun.sleep(SLOT_WAIT_DELAYS[attempt]);
            }
        }
    }

    /** The workspace's default upload region (needed by manifest/commit). */
    async getRegion(): Promise<string> {
        if (this.region) return this.region;
        try {
            const d = await this.req<{ workspace: { default_region?: string } }>(`/api/workspaces/${this.workspaceId}`, { method: "GET" });
            this.region = d.workspace?.default_region || "auto";
        } catch {
            this.region = "auto";
        }
        return this.region;
    }

    /** Full or delta snapshot, paginated by cursor. Folders come on the first page. */
    async snapshot(folderId: string | null, opts: { since?: number; hashes?: boolean } = {}): Promise<{ files: SnapshotFile[]; folders: FolderNode[]; truncated: boolean; withheld: string[] }> {
        const files: SnapshotFile[] = [];
        let folders: FolderNode[] = [];
        let withheld: string[] = [];
        let cursor: string | undefined;
        let first = true;
        let truncated = false;
        do {
            const params = new URLSearchParams({ workspace_id: this.workspaceId, limit: "5000" });
            if (folderId) params.set("folder_id", folderId);
            if (opts.since) params.set("since", String(opts.since));
            // Ask for each file's SHA-256 (verify, upload --skip-existing).
            // A server that predates the field ignores the flag, and every
            // file then reads as "not hashed yet".
            if (opts.hashes) params.set("hashes", "1");
            if (cursor) params.set("cursor", cursor);
            const data = await this.req<SnapshotResponse>(`/api/sync/snapshot?${params}`, { method: "GET" });
            // Without its files, or without the folders that say where they
            // are, every file here would read as deleted on dosya.
            if (!Array.isArray(data?.files) || (first && !Array.isArray(data.folders))) {
                throw new Error("dosya's list of files came back incomplete, so nothing was compared. Nothing was changed; try again.");
            }
            files.push(...data.files);
            if (first) {
                folders = data.folders;
                if (Array.isArray(data.withheld_folder_ids)) withheld = data.withheld_folder_ids.filter(id => typeof id === "string");
                first = false;
            }
            // The server says there's more but gave no cursor to fetch it - the
            // remote view is PARTIAL. Flag it so the engine suppresses deletions
            // (a tracked file missing from a truncated snapshot is NOT a delete).
            if (data.hasMore && !data.nextCursor) { truncated = true; break; }
            cursor = data.hasMore ? data.nextCursor ?? undefined : undefined;
        } while (cursor);
        return { files, folders, truncated, withheld };
    }

    /**
     * Upload brand-new files via manifest → presigned PUT → commit, batched.
     * PUTs within a batch run concurrently (bounded by `opts.concurrency`) -
     * uploading one file at a time is latency-bound and crawls on a big push.
     * A single file's failure is reported via `opts.onError` and skipped rather
     * than aborting the whole batch (it retries next cycle). `opts.onProgress`
     * fires after each success with the running count + file size for the ETA.
     */
    async uploadNew(items: UploadItem[], opts: UploadNewOpts = {}): Promise<{ committed: number; files: UploadedNewFile[] }> {
        if (items.length === 0) return { committed: 0, files: [] };
        const region = await this.getRegion();
        const sem = new Semaphore(Math.max(1, opts.concurrency ?? DEFAULT_SYNC_PARALLEL));

        // The server caps manifest/commit at 5000 files per request, so a large
        // sync (thousands of new files) must be chunked or it's rejected wholesale.
        // Committing each batch also means an interrupted run resumes: the server
        // dedups already-committed files out of the next manifest.
        let committed = 0;
        let putDone = 0;
        const files: UploadedNewFile[] = [];

        for (const slice of commitBatches(items)) {

            const manifest = await this.req<{
                uploads: { relPath: string; fileId: string; r2Key: string; name: string; url: string; size: number; folderId: string | null; contentType: string; ext: string | null }[];
                refused?: { relPath: string; error: string }[];
                skipped?: number;
            }>("/api/sync/manifest", {
                method: "POST",
                body: {
                    workspace_id: this.workspaceId,
                    folder_id: null,
                    region,
                    files: slice.map(i => ({ relPath: i.relPath, name: i.name, size: i.size, folder_id: i.folderId })),
                },
            });

            const byRel = new Map(slice.map(i => [i.relPath, i]));
            // Every item comes back as exactly one of: an upload URL, a refusal,
            // or a skip (already there by name and size). Refusals and skips
            // used to vanish without a word, so a run that uploaded nothing
            // could still report 0 failures.
            const answered = new Set<string>();
            for (const u of manifest.uploads ?? []) answered.add(u.relPath);
            for (const r of manifest.refused ?? []) {
                answered.add(r.relPath);
                if (byRel.has(r.relPath)) opts.onError?.(r.relPath, new Error(r.error || "refused by the server"));
            }
            // A skip is only believable when the server counted it as one. A
            // file the answer leaves out with no matching skip count was
            // neither uploaded nor refused, and reporting it as done meant a
            // run could say "ok" for a file the server never got.
            const unanswered = slice.filter(i => !answered.has(i.relPath));
            const skipsBelievable = typeof manifest.skipped === "number" && unanswered.length <= manifest.skipped;
            for (const i of unanswered) {
                if (skipsBelievable) opts.onSkip?.(i.relPath);
                else opts.onError?.(i.relPath, new Error("not uploaded: the server returned neither an upload slot nor a refusal for this file. It is tried again on the next run."));
            }
            // `sha256` is the digest of the exact bytes PUT. A server that
            // knows the field reads the stored object back, refuses it when
            // it differs and stores the hash at once; an older one ignores it.
            type CommitFile = { file_id: string; r2_key: string; name: string; size: number; folder_id: string | null; content_type: string; ext: string | null; sha256: string };
            type PutOutcome = { cf: CommitFile; relPath: string };

            const results = await Promise.all((manifest.uploads ?? []).map(u => sem.run(async (): Promise<PutOutcome | null> => {
                const item = byRel.get(u.relPath);
                if (!item) return null;
                try {
                    // Buffer the file rather than passing the BunFile directly - a
                    // BunFile as a fetch body segfaults the compiled binary (Bun bug),
                    // and a known Content-Length is what R2's presigned PUT expects.
                    // The buffer is hashed, so the digest is of exactly the bytes
                    // sent; the identity checks on either side of the read tell
                    // whether those bytes are one state of the file.
                    const before = fileIdentity(item.localPath);
                    if (before.size !== item.size) throw new FileChangedDuringUploadError(item.localPath, `it is ${before.size} bytes, the upload was opened for ${item.size}`);
                    const body = await sourceFile(item.localPath).arrayBuffer();
                    const sha256 = new Bun.CryptoHasher("sha256").update(new Uint8Array(body)).digest("hex");
                    const changed = await contentStillMatches(item.localPath, before, fileIdentity(item.localPath), sha256);
                    if (changed) throw new FileChangedDuringUploadError(item.localPath, changed);
                    const res = await fetch(u.url, {
                        method: "PUT",
                        body,
                        headers: { "Content-Type": u.contentType },
                        signal: AbortSignal.timeout(getLongTimeout(600_000)),
                    });
                    if (!res.ok) throw new Error(`R2 PUT failed for ${u.name}: HTTP ${res.status}`);
                    opts.onProgress?.(++putDone, item.size);
                    return { cf: { file_id: u.fileId, r2_key: u.r2Key, name: u.name, size: u.size, folder_id: u.folderId, content_type: u.contentType, ext: u.ext, sha256 }, relPath: u.relPath };
                } catch (err) {
                    opts.onError?.(u.relPath, err as Error);
                    return null;
                }
            })));

            const done = results.filter((f): f is PutOutcome => f !== null);
            if (done.length > 0) {
                const commit = await this.req<{ committed: number; committed_at?: number; refused?: { file_id: string; error: string }[]; already_committed?: unknown[] }>("/api/sync/commit", {
                    method: "POST",
                    body: { workspace_id: this.workspaceId, region, files: done.map(d => d.cf) },
                });
                // A file the commit refused did NOT land: its id names no row.
                // Recording it as uploaded is what turned a refused edit into a
                // local delete one run later (bug report 2026-12-05, issue 2).
                const refused = new Map((commit.refused ?? []).map(r => [r.file_id, r.error]));
                const landed = done.filter(d => !refused.has(d.cf.file_id));
                for (const d of done) {
                    const why = refused.get(d.cf.file_id);
                    if (why === "hash_mismatch") {
                        // The stored object is not the bytes this run read and
                        // hashed. Nothing was committed; the next run uploads
                        // the file again.
                        opts.onError?.(d.relPath, new FileChangedDuringUploadError(d.relPath, "the copy dosya received does not match the checksum taken before sending"));
                    } else if (why !== undefined) {
                        opts.onError?.(d.relPath, new Error(`not committed: ${why || "refused by the server"}`));
                    }
                }
                // `committed` is how many rows the server actually wrote. Fewer
                // than we sent, with no refusal naming the rest, means some
                // files did not land and the answer does not say which. None
                // of the batch is recorded as uploaded then: a file recorded
                // as synced that is not on the server reads as "deleted on the
                // server" on the next run, and that run deletes the local
                // copy. The next run lists the server and pairs whatever did
                // land (by content when it can).
                // A retried commit request can find some rows already written by
                // the first attempt; a newer server names those ids in
                // `already_committed` instead of counting them again. They are
                // on the server, so they count as confirmed.
                const replayed = new Set((commit.already_committed ?? []).filter((id): id is string => typeof id === "string"));
                const confirmed = typeof commit.committed === "number"
                    ? commit.committed + landed.filter(d => replayed.has(d.cf.file_id)).length
                    : NaN;
                if (!(confirmed >= landed.length)) {
                    const n = typeof commit.committed === "number" ? commit.committed : "none";
                    for (const d of landed) {
                        opts.onError?.(d.relPath, new Error(`not confirmed: the server committed ${n} of the ${landed.length} file(s) sent with this one and did not say which. It is not recorded as synced and is compared again on the next run.`));
                    }
                    continue;
                }
                committed += landed.length;
                // committed_at is the updated_at every row in this batch got; an
                // older server omits it → null → the engine takes it from the
                // next listing instead of guessing a timestamp.
                const ts = typeof commit.committed_at === "number" ? commit.committed_at : null;
                for (const d of landed) {
                    files.push({ relPath: d.relPath, fileId: d.cf.file_id, name: d.cf.name, folderId: d.cf.folder_id, size: d.cf.size, updatedAt: ts, version: 1 });
                }
            }
        }

        return { committed, files };
    }

    /**
     * Upload one file. When `fileId` is set it records a new version; when null
     * it creates a new file. A small file goes up in one request. Everything
     * else goes through `upload/init`, streaming, never buffering the whole
     * file: large files (server returns `resumable`) go multipart with per-part
     * retry and cross-run resume via an on-disk sidecar; otherwise a single
     * streamed PUT. The `X-Dosya-Sync` header suppresses the activity event,
     * matching the batch path.
     *
     * `expectedVersion` is the version of `fileId` this upload was made from.
     * When dosya has another one by now, nothing is stored and the error is one
     * isVersionConflict knows.
     */
    async uploadViaInit(
        localPath: string, name: string, size: number, mime: string, folderId: string | null, fileId: string | null,
        opts: { expectedVersion?: number; fresh?: boolean } = {},
    ): Promise<UploadResult> {
        const { expectedVersion, fresh = false } = opts;
        // Reuse an interrupted session for this exact file (cross-run resume).
        // `fresh` skips that: set on the one retry after the server's record
        // contradicted the sidecar, or its session turned out to be gone.
        const dest = { workspace_id: this.workspaceId, folder_id: folderId, file_id: fileId, file_name: name };
        let discarded: DiscardedUploadSession | null = null;
        const resumed = fresh ? null : loadUploadSession(localPath, size, this.client.apiBase, dest, (d) => { discarded = d; });
        // A resume file that cannot be continued (an older CLI's, or one for
        // other contents): give up its server session so it stops holding an
        // upload slot, and say so once - as `dosya upload` does.
        if (discarded) await abandonDiscardedSession(this.client, localPath, discarded, SYNC_HEADER);
        let sessionId: string;
        let uploadUrl: string;
        let resumable: ResumableInfo | null;

        if (resumed) {
            sessionId = resumed.session_id;
            uploadUrl = `/api/upload/${resumed.session_id}`;
            resumable = resumed.resumable;
        } else {
            const sent = size <= ONE_REQUEST_MAX_BYTES ? await this.putInOneRequest(localPath, size, mime, dest, expectedVersion) : null;
            if (sent) return sent;
            const init = await this.initWithSlotWait<{ session_id: string; upload_url: string; resumable: ResumableInfo | null }>(
                { workspace_id: this.workspaceId, file_name: name, file_size: size, mime_type: mime, folder_id: folderId, ...(fileId ? { file_id: fileId } : {}), ...(expectedVersion ? { expected_version: expectedVersion } : {}) },
                name,
            );
            sessionId = init.session_id;
            uploadUrl = init.upload_url;
            resumable = init.resumable;
            // Persist before sending bytes so an interrupt mid-upload can resume.
            if (resumable) saveUploadSession(localPath, makeSidecar(localPath, sessionId, size, resumable, dest));
        }

        if (resumable) {
            let f;
            try {
                f = await uploadMultipart({ client: this.client, filePath: localPath, size, sessionId, resumable, concurrency: 4, bar: null, headers: SYNC_HEADER, resumed: resumed !== null });
            } catch (err) {
                // The server has thrown the parts away: nothing can finish
                // this session, so no later run may come back to it.
                // Nor one that was opened for an older version of the file.
                const gone = err instanceof UploadSessionGoneError || isVersionConflict(err);
                if (gone) removeUploadSession(localPath);
                // The server's record of a resumed session is for another
                // upload: the sidecar is stale or planted. Nothing was sent.
                // Drop it and upload through a session of our own, as for a
                // resumed session that is gone.
                if (resumed && (gone || err instanceof UploadSessionMismatchError)) {
                    debug(`sync: ${(err as Error).message}; starting a new upload for ${name}`);
                    removeUploadSession(localPath);
                    return this.uploadViaInit(localPath, name, size, mime, folderId, fileId, { expectedVersion, fresh: true });
                }
                throw err;
            }
            removeUploadSession(localPath); // success - drop the sidecar
            // The complete response's created_at equals the file row's updated_at
            // (one `now` per request, both branches).
            return { fileId: f.id, version: f.version ?? 1, updatedAt: typeof f.created_at === "number" ? f.created_at : null, size: f.size_bytes ?? size };
        }
        return this.putWholeFile(localPath, name, size, mime, uploadUrl, fileId);
    }

    /**
     * A small file in one request, guarded as putWholeFile guards it. Null
     * when it has to go in two steps.
     */
    private async putInOneRequest(localPath: string, size: number, mime: string, dest: UploadDestination, expectedVersion?: number): Promise<UploadResult | null> {
        const { before, after, bytes, sha256 } = await readWhole(localPath, size);
        const whileRead = await contentStillMatches(localPath, before, after, sha256);
        if (whileRead) throw new FileChangedDuringUploadError(localPath, whileRead);
        let stored: UploadedFile | null;
        try {
            stored = await sendInOneRequest({
                client: this.client, dest, expectedVersion, bytes, sha256, slotWaits: SLOT_WAIT_DELAYS,
                headers: { "Content-Type": mime || "application/octet-stream", ...SYNC_HEADER },
            });
        } catch (err) {
            if (err instanceof ApiError && err.status === 400 && err.message === HASH_MISMATCH) throw refusedByChecksum(localPath);
            throw err;
        }
        return stored && this.resultOf(stored, localPath, size, dest.file_id, after, sha256);
    }

    /**
     * One streamed PUT of a whole file (under the server's multipart
     * threshold), guarded the way `dosya upload` guards it: the SHA-256 of
     * the bytes about to be sent goes in the request, so the server refuses
     * a body that does not match it (a file rewritten while it streams)
     * instead of storing a mixture of two versions. The file's identity is
     * checked again once the PUT returns; a change means the bytes sent may
     * not be the file as it now is, and the run must not call that synced.
     */
    private async putWholeFile(localPath: string, name: string, size: number, mime: string, uploadUrl: string, fileId: string | null): Promise<UploadResult> {
        const before = fileIdentity(localPath);
        if (before.size !== size) throw new FileChangedDuringUploadError(localPath, `it is ${before.size} bytes, the upload was opened for ${size}`);
        const sha256 = await sha256File(localPath);
        // A change while hashing: a metadata-only one (change time) is
        // settled by the bytes, anything else stops the upload.
        const hashedAt = fileIdentity(localPath);
        const hashed = await contentStillMatches(localPath, before, hashedAt, sha256);
        if (hashed) throw new FileChangedDuringUploadError(localPath, hashed);

        const res = await this.client.request<{ file?: { id: string; version?: number; created_at?: number; size_bytes?: number } }>(uploadUrl, {
            method: "PUT",
            rawBody: sourceFile(localPath).stream(),
            headers: { "Content-Type": mime || "application/octet-stream", "Content-Length": String(size), [SHA256_HEADER]: sha256, ...SYNC_HEADER },
            timeout: getLongTimeout(600_000),
        });
        if (!res.ok) {
            const e = res.data as unknown as { error?: string };
            if (res.status === 400 && e?.error === HASH_MISMATCH) throw refusedByChecksum(localPath);
            if (res.status === 409 && e?.error === VERSION_CONFLICT) throw new ApiError(VERSION_CONFLICT, 409);
            throw new Error(`Upload failed for ${name}: HTTP ${res.status}`);
        }
        return this.resultOf(res.data?.file, localPath, size, fileId, hashedAt, sha256);
    }

    /**
     * What a whole-file request stored, once the file has been looked at
     * again. `hashedAt` is its identity when `sha256` was taken.
     */
    private async resultOf(
        f: { id: string; version?: number; created_at?: number; size_bytes?: number } | undefined,
        localPath: string, size: number, fileId: string | null, hashedAt: FileIdentity, sha256: string,
    ): Promise<UploadResult> {
        const result: UploadResult = {
            fileId: f?.id ?? fileId ?? "",
            version: f?.version ?? 1,
            updatedAt: typeof f?.created_at === "number" ? f.created_at : null,
            size: f?.size_bytes ?? size,
        };
        // The server checked the body against `sha256`, so the stored copy is
        // the bytes that were hashed. A change since then means the file is no
        // longer that copy - unless only its change time moved and its bytes
        // still hash the same (a Finder tag, an indexer's mark).
        const after = await contentStillMatches(localPath, hashedAt, fileIdentity(localPath), sha256);
        if (after) throw new ChangedAfterUploadError(localPath, after, result);
        return result;
    }

    /** Upload a new version of an existing file (delegates to {@link uploadViaInit}). */
    async uploadVersion(localPath: string, name: string, size: number, mime: string, fileId: string, folderId: string | null, expectedVersion?: number): Promise<UploadResult> {
        return this.uploadViaInit(localPath, name, size, mime, folderId, fileId, { expectedVersion });
    }

    async downloadUrls(fileIds: string[]): Promise<{ fileId: string; url: string; name: string; size: number }[]> {
        if (fileIds.length === 0) return [];
        // The server caps download-manifest at 500 ids per request, so a large
        // pull (thousands of files) must be batched or it's rejected wholesale.
        const BATCH = 500;
        const out: { fileId: string; url: string; name: string; size: number }[] = [];
        for (let start = 0; start < fileIds.length; start += BATCH) {
            const slice = fileIds.slice(start, start + BATCH);
            const data = await this.req<{ downloads: { fileId: string; url: string; name: string; size: number }[] }>(
                "/api/sync/download-manifest",
                { method: "POST", body: { workspace_id: this.workspaceId, file_ids: slice } },
            );
            out.push(...(data.downloads ?? []));
        }
        return out;
    }

    /** Which of these chunk hashes the workspace does NOT already have. */
    async chunksMissing(hashes: string[]): Promise<Set<string>> {
        const uniq = [...new Set(hashes)];
        const out = new Set<string>();
        const BATCH = 20000; // server MAX_HASHES
        for (let i = 0; i < uniq.length; i += BATCH) {
            const d = await this.req<{ missing: string[] }>("/api/sync/chunks/missing", {
                method: "POST",
                body: { workspace_id: this.workspaceId, hashes: uniq.slice(i, i + BATCH) },
            });
            for (const h of d.missing ?? []) out.add(h);
        }
        return out;
    }

    /** Presigned R2 PUT urls for a set of chunks, keyed by hash. */
    async chunksPresign(chunks: { hash: string; size: number }[], region: string): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        const BATCH = 5000; // server MAX_CHUNKS
        for (let i = 0; i < chunks.length; i += BATCH) {
            const d = await this.req<{ uploads: { hash: string; url: string }[] }>("/api/sync/chunks/presign", {
                method: "POST",
                body: { workspace_id: this.workspaceId, region, chunks: chunks.slice(i, i + BATCH) },
            });
            for (const u of d.uploads ?? []) out.set(u.hash, u.url);
        }
        return out;
    }

    /**
     * Block-level delta upload of a new version: chunk the file, upload only the
     * chunks the workspace lacks, then commit the ordered manifest (the server
     * reassembles). Caller guarantees size <= DELTA_MAX_BYTES.
     *
     * Guarded like putWholeFile: the list of blocks has to describe one state
     * of the file, each block sent has to be the one in the list, and a file
     * that changed once it was sent is not called synced.
     */
    async uploadDelta(localPath: string, name: string, size: number, mime: string, fileId: string | null, folderId: string | null, expectedVersion?: number): Promise<UploadResult> {
        const region = await this.getRegion();
        const before = fileIdentity(localPath);
        if (before.size !== size) throw new FileChangedDuringUploadError(localPath, `it is ${before.size} bytes, the upload was opened for ${size}`);
        const manifest = await chunkFile(localPath);
        const digest = blocksDigest(manifest);
        const digestNow = async (path: string) => blocksDigest(await chunkFile(path));
        const listedAt = fileIdentity(localPath);
        const whileListed = await contentStillMatches(localPath, before, listedAt, digest, digestNow);
        if (whileListed) throw new FileChangedDuringUploadError(localPath, whileListed);
        const missing = await this.chunksMissing(manifest.map(c => c.hash));

        const seen = new Set<string>();
        const toUpload = manifest.filter(c => missing.has(c.hash) && !seen.has(c.hash) && (seen.add(c.hash), true));

        if (toUpload.length > 0) {
            const urls = await this.chunksPresign(toUpload.map(c => ({ hash: c.hash, size: c.size })), region);
            const file = sourceFile(localPath);
            for (const c of toUpload) {
                const url = urls.get(c.hash);
                if (!url) throw new Error(`no presigned url for chunk ${c.hash.slice(0, 8)}`);
                // Buffer the chunk (see the note in uploadNew: a BunFile/Blob
                // body segfaults the compiled binary).
                const block = await file.slice(c.offset, c.offset + c.size).arrayBuffer();
                if (chunkBytesHash(new Uint8Array(block)) !== c.hash) throw new FileChangedDuringUploadError(localPath, "its contents changed");
                const res = await fetch(url, {
                    method: "PUT",
                    body: block,
                    headers: { "Content-Type": "application/octet-stream" },
                    signal: AbortSignal.timeout(getLongTimeout(600_000)),
                });
                if (!res.ok) throw new Error(`chunk PUT failed (${c.hash.slice(0, 8)}): HTTP ${res.status}`);
            }
        }

        const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : null;
        const commit = await this.req<{ file_id: string; version?: number; updated_at?: number }>("/api/sync/chunks/commit", {
            method: "POST",
            body: {
                workspace_id: this.workspaceId,
                region,
                file_id: fileId,
                ...(expectedVersion ? { expected_version: expectedVersion } : {}),
                folder_id: folderId,
                name,
                size,
                content_type: mime,
                ext,
                chunks: manifest.map(c => ({ hash: c.hash, size: c.size })),
            },
        });
        const result: UploadResult = {
            fileId: commit.file_id ?? fileId ?? "",
            version: commit.version ?? 1,
            updatedAt: typeof commit.updated_at === "number" ? commit.updated_at : null,
            size,
        };
        const after = await contentStillMatches(localPath, listedAt, fileIdentity(localPath), digest, digestNow);
        if (after) throw new ChangedAfterUploadError(localPath, after, result);
        return result;
    }

    async moveFile(id: string, folderId: string | null): Promise<void> {
        await this.req(`/api/files/${encodeURIComponent(id)}/move`, { method: "PUT", body: { folder_id: folderId } });
    }

    async renameFile(id: string, name: string): Promise<void> {
        await this.req(`/api/files/${encodeURIComponent(id)}/rename`, { method: "PUT", body: { name } });
    }

    /**
     * Move a file to the trash. The request says that it may only do that: a
     * plain DELETE erases a file that is in the trash already, and this one can
     * arrive twice. fetch sends it again by itself when a kept connection drops
     * before the answer, and the next run asks again after a failure.
     *
     * Already in the trash is an ok answer, and a file that is not there any
     * more (404) is what the sync wanted.
     */
    async deleteFile(id: string): Promise<void> {
        try {
            await this.req(`/api/files/${encodeURIComponent(id)}?trash_only=1`, { method: "DELETE" });
        } catch (err) {
            if (!(err instanceof ApiError && err.status === 404)) throw err;
        }
    }

    /** Create one folder segment (idempotent server-side), returning its id. */
    async createFolder(name: string, parentId: string | null): Promise<string> {
        const d = await this.req<{ folder?: { id: string }; id?: string }>("/api/folders", {
            method: "POST",
            body: { workspace_id: this.workspaceId, name, parent_id: parentId },
        });
        const id = d.folder?.id ?? d.id;
        if (!id) throw new Error(`Folder create for "${name}" returned no id`);
        return id;
    }

    /**
     * Create many sibling folders (all under the same already-existing parents)
     * in one request, returning a `parentId|name -> id` map. The server caps a
     * batch at 500, so callers chunk. This turns a first backup's thousands of
     * per-folder round-trips (~48 min for 29k folders) into a handful (~1s).
     */
    async createFoldersBatch(items: { name: string; parentId: string | null }[]): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        const BATCH = 500;
        for (let i = 0; i < items.length; i += BATCH) {
            const slice = items.slice(i, i + BATCH);
            const d = await this.req<{ folders?: { name: string; parent_id: string | null; id: string }[] }>("/api/folders/batch", {
                method: "POST",
                body: { workspace_id: this.workspaceId, folders: slice.map(f => ({ name: f.name, parent_id: f.parentId })) },
            });
            for (const f of d.folders ?? []) out.set(`${f.parent_id ?? "null"}|${f.name}`, f.id);
        }
        return out;
    }
}
