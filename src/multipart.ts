import { existsSync, readFileSync, writeFileSync, unlinkSync, renameSync, statSync } from "fs";
import { randomInt } from "crypto";
import { VERSION_CONFLICT, type DosyaClient } from "./client";
import type { FileProgress } from "./progress";
import { debug, warn } from "./output";
import { ApiError } from "./errors";
import { getLongTimeout } from "./runtime";
import { sha256File } from "./hash";
import { pinnedStat, sourceFile } from "./pinned-source";

/**
 * Header carrying the SHA-256 of the whole file, on a single PUT and on the
 * complete call of an upload in parts. Lowercase hex. A single PUT with other
 * bytes is refused. The parts are only put together at the complete call, so
 * there the server hashes the stored file afterwards and reports a difference;
 * `dosya verify` compares the two hashes at any later time.
 */
export const SHA256_HEADER = "X-Dosya-Sha256";

/**
 * What identifies one state of a local file. A same-size rewrite whose
 * modification time was put back still changes the change time (no
 * unprivileged call can set it), and a file replaced by rename gets a new
 * inode, so the four together tell "the bytes may have changed" apart from
 * "untouched".
 */
export interface FileIdentity {
    size: number;
    /** Nanosecond timestamps and inode as decimal strings (exact, unlike a float of milliseconds). */
    mtimeNs: string;
    ctimeNs: string;
    ino: string;
}

export function fileIdentity(filePath: string): FileIdentity {
    // Full precision: two writes in the same millisecond must still differ.
    // A pinned sync source is statted through its checked descriptor
    // (./pinned-source.ts), so a swapped folder is refused, not measured.
    const st = pinnedStat(filePath) ?? statSync(filePath, { bigint: true });
    return { size: Number(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs), ino: String(st.ino) };
}

/** What differs between two identities of a file, or null when nothing does. */
export function identityChange(a: FileIdentity, b: FileIdentity): string | null {
    if (a.size !== b.size) return `its size went from ${a.size} to ${b.size} bytes`;
    if (a.mtimeNs !== b.mtimeNs) return "its modification time changed";
    if (a.ctimeNs !== b.ctimeNs) return "its change time changed";
    if (a.ino !== b.ino) return "it was replaced by another file";
    return null;
}

/**
 * True when only the change time moved: same size, same modification time,
 * same inode. Setting an extended attribute (a Finder tag, a Spotlight or
 * backup indexer's mark) or changing permissions does exactly that without
 * touching a byte, and so does a same-size rewrite whose modification time
 * was put back - so this alone proves nothing either way; the bytes decide.
 */
export function isChangeTimeOnly(a: FileIdentity, b: FileIdentity): boolean {
    return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ino === b.ino && a.ctimeNs !== b.ctimeNs;
}

/**
 * Read the file once, in the upload's part plan: the whole file's SHA-256 and
 * the SHA-256 of each part in `parts`. One part in memory at a time.
 */
export async function hashFileParts(filePath: string, size: number, partSize: number, parts: Set<number>): Promise<{ whole: string; parts: Map<number, string> }> {
    const file = sourceFile(filePath);
    const whole = new Bun.CryptoHasher("sha256");
    const out = new Map<number, string>();
    const total = Math.max(1, Math.ceil(size / partSize));
    for (let n = 1; n <= total; n++) {
        const start = (n - 1) * partSize;
        const data = new Uint8Array(await file.slice(start, Math.min(start + partSize, size)).arrayBuffer());
        whole.update(data);
        if (parts.has(n)) out.set(n, new Bun.CryptoHasher("sha256").update(data).digest("hex"));
    }
    return { whole: whole.digest("hex"), parts: out };
}

/**
 * The local file changed while it was being uploaded. Its parts may come from
 * two different versions of the file, so the upload is not completed: storing
 * that mixture and calling it a success is the one outcome a backup must never
 * have.
 */
export class FileChangedDuringUploadError extends Error {
    constructor(filePath: string, what: string) {
        super(`${filePath} changed while it was being uploaded (${what}). Nothing was stored; upload it again once it is no longer being written.`);
        this.name = "FileChangedDuringUploadError";
    }
}

/**
 * Resumable multipart upload.
 *
 * A single streamed PUT cannot be retried - a ReadableStream is consumed once -
 * so a large upload that failed at 90% used to restart from zero. The API
 * exposes a part-based protocol where every part is idempotent, which makes
 * both per-part retry and resume-across-runs possible.
 */

export interface ResumableInfo {
    part_size: number;
    total_parts: number;
    part_upload_url: string;
    complete_url: string;
    status_url: string;
    /**
     * True when the server has prepared the upload already, so that all parts
     * may go at once. Older servers leave it out. It holds for the session just
     * opened and is not saved for a resume (makeSidecar).
     */
    parallel_parts?: boolean;
}

export interface UploadedFile {
    id: string;
    name: string;
    size_bytes: number;
    version: number;
    /** Server row timestamp (== the row's updated_at); absent on older servers. */
    created_at?: number;
}

interface StatusResponse {
    ok: boolean;
    /** The session the status is for; absent on older servers. */
    session_id?: string;
    status: string;
    size_bytes: number;
    part_size: number | null;
    total_parts: number | null;
    bytes_uploaded: number;
    uploaded_parts: number[];
    has_multipart: boolean;
}

interface PartResponse {
    ok: boolean;
    part_number: number;
    etag: string;
    already_uploaded?: boolean;
}

interface CompleteResponse {
    ok: boolean;
    file: UploadedFile;
}

/**
 * Where an upload is going. A session is opened FOR a destination - the
 * server fixed the workspace, folder, name and (for a version) the file id
 * when it was created - so resuming it uploads there, whatever the current
 * command asked for. An interrupted upload to folder D, re-run with
 * `--folder E`, used to complete into D and report success (bug report
 * 2026-12-05, issue 7).
 */
export interface UploadDestination {
    workspace_id: string;
    folder_id: string | null;
    /** Set when the upload records a new version of this file. */
    file_id: string | null;
    file_name: string;
}

/** Sidecar recording an in-progress session so a later run can resume it. */
interface UploadSidecar {
    session_id: string;
    file_size: number;
    mtime_ms: number;
    /**
     * Change time and inode at the time the session was opened. Size and
     * mtime alone let a same-size rewrite with its old mtime put back resume
     * the session, and the finished object mixed parts of both versions.
     * Sidecars without them are never resumed.
     */
    ctime_ns?: string;
    ino?: string;
    resumable: ResumableInfo;
    /** Absent in sidecars written before 2026-12-05; those are never resumed. */
    dest?: UploadDestination;
}

/** Suffix of the CLI's resume sidecar, written next to the file being uploaded. */
export const UPLOAD_SIDECAR_SUFFIX = ".dosya-upload";

function sidecarPath(filePath: string): string {
    return `${filePath}${UPLOAD_SIDECAR_SUFFIX}`;
}

/**
 * True for the CLI's own resume files: `<name>.dosya-upload` and the
 * `<name>.dosya-upload.<pid>.tmp` it writes on the way. They hold a session
 * id and resume paths, are never user data, and must not be uploaded by a
 * folder upload (bug report 2026-12-05, issue 10).
 */
export function isUploadSidecarName(name: string): boolean {
    return name.endsWith(UPLOAD_SIDECAR_SUFFIX) || /\.dosya-upload\.\d+\.tmp$/.test(name);
}

/**
 * True for every working file the CLI leaves next to user files: upload resume
 * state (`.dosya-upload`, `.dosya-upload.<pid>.tmp`), download resume state
 * (`.dosya-download`, `.dosya-download.<pid>.tmp`), an unfinished parallel
 * download (`.dosya-part`), a streamed download before its rename
 * (`.dosya-partial`, also with a random infix) and sync's case-sensitivity
 * probe. None is user data, and a folder upload taken while a download was
 * interrupted used to send the half-written `.dosya-part` up as a file. Same
 * set as the sync engine's DEFAULT_IGNORES.
 */
export function isCliTempName(name: string): boolean {
    return isUploadSidecarName(name)
        || /\.dosya-download(\.\d+\.tmp)?$/.test(name)
        || /\.dosya-part$/.test(name)
        || /\.dosya-partial$/.test(name)
        || /^\.dosya-case-probe-/.test(name);
}

function sameDestination(a: UploadDestination | undefined, b: UploadDestination): boolean {
    return !!a
        && a.workspace_id === b.workspace_id
        && (a.folder_id ?? null) === (b.folder_id ?? null)
        && (a.file_id ?? null) === (b.file_id ?? null)
        && a.file_name === b.file_name;
}

/**
 * A session id as the server mints it: `upl_<workspace>_<random>`, or the
 * older `upl_<random>`. Letters, digits, `_` and `-` only, so it can never
 * carry a `/`, `.`, `%`, `?` or `#` into the URL it is placed in.
 */
const SESSION_ID_RE = /^upl_[A-Za-z0-9_-]+$/;

/**
 * The workspace a session id names (`upl_<workspace>_<random>`; the random
 * half has no underscore), or null for the older `upl_<random>` shape.
 * Mirrors workspaceOfSessionId on the server.
 */
function workspaceOfSessionId(id: string): string | null {
    const rest = id.slice("upl_".length);
    const cut = rest.lastIndexOf("_");
    if (cut <= 0 || cut === rest.length - 1) return null;
    return rest.slice(0, cut);
}

/**
 * Whether `url` is exactly `expectedPath` on the API: that literal relative
 * path, or the API base followed by it. The client resolves a relative path
 * as `apiBase + path` and sends anything starting with "http" as given, so
 * these are the only two spellings that reach the expected endpoint. The
 * comparison is on the literal string, so nothing URL parsing would normalise
 * (`..`, `%2e`, a doubled slash, a backslash, a query) can pass, and a URL on
 * another origin never matches.
 */
function isSessionUrl(url: unknown, expectedPath: string, apiBase: string): boolean {
    if (typeof url !== "string") return false;
    return url === expectedPath || url === `${apiBase.replace(/\/$/, "")}${expectedPath}`;
}

/** The part count the server plans for a file (lib/upload/part-size.ts): at least one. */
function expectedTotalParts(size: number, partSize: number): number {
    return Math.max(1, Math.ceil(size / partSize));
}

/**
 * Why a sidecar's resume state does not describe an upload session for this
 * file, or null when it does.
 *
 * Same-origin alone is not enough: the complete call is an authenticated POST
 * and the part calls are authenticated PUTs carrying the file's bytes, so a
 * planted sidecar with `total_parts: 0` and `complete_url` set to any other
 * API path made the CLI POST there with the user's key (bounty report
 * 2026-12-12). The state is therefore bound to the one session it names:
 *
 * - the session id has the server's shape and, when it names a workspace, it
 *   is the workspace this upload is going to;
 * - each URL is exactly that session's endpoint, as upload/init returns it:
 *   `/api/upload/<id>/part`, `/complete` and `/status`. Parts go through the
 *   API too (there are no presigned part URLs), so nothing else is valid;
 * - the part plan matches the file: a positive whole part size, and exactly
 *   the number of parts that size gives for this file.
 */
function resumeStateProblem(sidecar: UploadSidecar, size: number, apiBase: string, dest: UploadDestination): string | null {
    const id = sidecar.session_id;
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) return "the session id is not one the server issues";
    const ws = workspaceOfSessionId(id);
    if (ws !== null && ws !== dest.workspace_id) return "the session belongs to another workspace";

    const r = sidecar.resumable;
    if (!r || typeof r !== "object") return "it has no resume state";
    const base = `/api/upload/${id}`;
    if (!isSessionUrl(r.part_upload_url, `${base}/part`, apiBase)
        || !isSessionUrl(r.status_url, `${base}/status`, apiBase)
        || !isSessionUrl(r.complete_url, `${base}/complete`, apiBase)) {
        return `a resume URL is not this session's endpoint on ${apiBase}`;
    }

    if (!Number.isSafeInteger(r.part_size) || r.part_size <= 0) return "the part size is not a positive whole number";
    if (!Number.isSafeInteger(r.total_parts) || r.total_parts !== expectedTotalParts(size, r.part_size)) {
        return "the part count does not match the file size";
    }
    return null;
}

/**
 * Load a resumable session for this exact file.
 *
 * Size, mtime, change time and inode must all match - resuming against
 * edited content would assemble a corrupt object from parts of two different
 * files.
 *
 * A sidecar is a plain file in the target's directory, so anyone who can write
 * that directory - a lower-privileged local user, a collaborator on a shared
 * folder - can plant one. Nothing in it is trusted beyond what
 * resumeStateProblem can tie to this file and to one upload session: URLs off
 * the API's origin would stream the file to another server, and URLs on it
 * but outside the session would make the CLI call another endpoint with the
 * user's key. A sidecar that fails is ignored and the upload starts fresh.
 */
export function loadUploadSession(
    filePath: string, size: number, apiBase: string, dest: UploadDestination,
    onDiscard?: (d: DiscardedUploadSession) => void,
): UploadSidecar | null {
    const p = sidecarPath(filePath);
    if (!existsSync(p)) return null;

    try {
        const sidecar = JSON.parse(readFileSync(p, "utf8")) as UploadSidecar;
        // Only a session id of the server's shape is ever named in a URL.
        const discardedId = typeof sidecar.session_id === "string" && SESSION_ID_RE.test(sidecar.session_id) ? sidecar.session_id : null;
        // Written by a CLI from before change time and inode were recorded:
        // it can never be resumed safely, but its server session may still
        // hold an upload slot until it expires.
        if (typeof sidecar.ctime_ns !== "string" || typeof sidecar.ino !== "string") {
            debug(`Discarding upload sidecar for ${filePath}: written by an older CLI`);
            removeUploadSession(filePath);
            onDiscard?.({ sessionId: discardedId, reason: "older-cli" });
            return null;
        }
        const now = fileIdentity(filePath);
        if (sidecar.file_size !== size || now.size !== size || sidecar.mtime_ms !== Math.floor(Number(now.mtimeNs) / 1e6)
            || sidecar.ctime_ns !== now.ctimeNs || sidecar.ino !== now.ino) {
            debug(`Ignoring stale upload sidecar for ${filePath} (file changed)`);
            removeUploadSession(filePath);
            onDiscard?.({ sessionId: discardedId, reason: "file-changed" });
            return null;
        }
        if (!sameDestination(sidecar.dest, dest)) {
            // Not discarded: the session still belongs to the other
            // destination. Saving the new session replaces it.
            debug(`Ignoring upload sidecar for ${filePath}: it resumes an upload to a different destination`);
            return null;
        }
        const problem = resumeStateProblem(sidecar, size, apiBase, dest);
        if (problem) {
            debug(`Refusing upload sidecar for ${filePath}: ${problem}`);
            return null;
        }
        return sidecar;
    } catch {
        return null;
    }
}

/** A resume sidecar that was found but cannot be continued, and was removed. */
export interface DiscardedUploadSession {
    /** The server session it named, when it had a well-formed one. */
    sessionId: string | null;
    /** "older-cli": written by a CLI version whose resume files cannot be checked; "file-changed": the file is not the one the session was opened for. */
    reason: "older-cli" | "file-changed";
}

/**
 * Give up on a discarded sidecar's server session, best effort, and say once
 * that the upload starts over. Without the abort an old session kept its
 * upload slot until the server's stale-session sweep retired it. The server
 * answers a session that is gone, or not this account's, as success, so the
 * call can do no harm; any failure is only logged in debug output.
 */
export async function abandonDiscardedSession(client: DosyaClient, filePath: string, d: DiscardedUploadSession, headers?: Record<string, string>): Promise<void> {
    if (d.sessionId) {
        await client.request(`/api/upload/${encodeURIComponent(d.sessionId)}`, { method: "DELETE", headers })
            .catch((err: Error) => debug(`Could not abort the earlier upload session: ${err.message}`));
    }
    if (d.reason === "older-cli") {
        warn(`${filePath}: an unfinished upload saved by an older version of the dosya CLI cannot be continued. It was discarded and the upload starts over.`);
    } else {
        debug(`${filePath}: the earlier unfinished upload was for different file contents; starting over`);
    }
}

export function saveUploadSession(filePath: string, sidecar: UploadSidecar): void {
    // A random digit infix and an exclusive create (bounty report 2026-12-18,
    // ct_iAQ2): the predictable `<pid>.tmp` name let another local account
    // plant a symlink there, and writeFileSync wrote through it as this user.
    // "wx" (O_CREAT|O_EXCL) refuses an existing file or link. Digits only, so
    // isUploadSidecarName and the sync excludes still match the temp name.
    const tmp = `${sidecarPath(filePath)}.${process.pid}${randomInt(1_000_000_000)}.tmp`;
    try {
        // Owner-only, like the config file: it names a live upload session.
        writeFileSync(tmp, JSON.stringify(sidecar), { mode: 0o600, flag: "wx" });
        renameSync(tmp, sidecarPath(filePath));
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        debug(`Could not persist upload session: ${(err as Error).message}`);
    }
}

export function removeUploadSession(filePath: string): void {
    try { unlinkSync(sidecarPath(filePath)); } catch {}
}

export function makeSidecar(filePath: string, sessionId: string, size: number, session: ResumableInfo, dest: UploadDestination): UploadSidecar {
    const id = fileIdentity(filePath);
    // A resumed upload goes by the parts the server holds, not by what init
    // once said about sending them at once.
    const { parallel_parts: _, ...resumable } = session;
    return {
        session_id: sessionId,
        file_size: size,
        mtime_ms: Math.floor(Number(id.mtimeNs) / 1e6),
        ctime_ns: id.ctimeNs,
        ino: id.ino,
        resumable,
        dest,
    };
}

/** R2 returns part etags quoted; normalize for comparison. */
function normalizeEtag(etag: string): string {
    return etag.replace(/^"|"$/g, "").toLowerCase();
}

/**
 * Bound concurrent part uploads.
 *
 * Each in-flight part holds its whole slice in memory, so this also caps peak
 * memory at roughly `limit * part_size`.
 */
class PartLimiter {
    private available: number;
    private queue: (() => void)[] = [];

    constructor(limit: number) {
        if (!Number.isInteger(limit) || limit < 1) {
            throw new RangeError(`Part concurrency must be a positive integer, got ${limit}`);
        }
        this.available = limit;
    }

    async acquire(): Promise<void> {
        if (this.available > 0) { this.available--; return; }
        await new Promise<void>(resolve => this.queue.push(resolve));
    }

    release(): void {
        const next = this.queue.shift();
        if (next) next();
        else this.available++;
    }
}

export interface MultipartOptions {
    client: DosyaClient;
    filePath: string;
    size: number;
    sessionId: string;
    resumable: ResumableInfo;
    /** Max parts in flight. Peak memory is roughly this times part_size. */
    concurrency: number;
    bar: FileProgress | null;
    /** Verify each part against the etag R2 returns (default true). */
    verify?: boolean;
    /**
     * Extra headers for the API-side calls (parts + complete). The sync engine
     * passes `X-Dosya-Sync: 1` so a large sync upload's `file_uploaded` event is
     * suppressed like the batch path - otherwise every big file spams activity.
     */
    headers?: Record<string, string>;
    /**
     * The session came from a sidecar, not from an init this run made. A 404
     * from its status read then means the server has no such session for
     * this account (expired, or opened by someone else and planted here), and
     * the upload stops before any byte is sent to it.
     */
    resumed?: boolean;
}

/**
 * The server's status for a resumed session describes a different upload than
 * the resume state does. Nothing has been sent when this is thrown; the caller
 * drops the sidecar and starts a fresh session.
 */
export class UploadSessionMismatchError extends Error {
    constructor(what: string) {
        super(`The saved upload session does not match the server's record (${what})`);
        this.name = "UploadSessionMismatchError";
    }
}

/**
 * The server has thrown the parts of this session away: there was no room for
 * the file at the end, or no permission for it any more. It still lists them,
 * so only the completion tells. No later try can finish the session; the
 * caller drops the sidecar and, when the session was a resumed one, starts a
 * fresh one. A busy server keeps the parts and does not answer this.
 */
export class UploadSessionGoneError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UploadSessionGoneError";
    }
}

/** What in a status response contradicts the session being resumed, or null. Absent fields are not compared. */
function statusMismatch(status: StatusResponse, sessionId: string, size: number, partSize: number, totalParts: number): string | null {
    if (typeof status.session_id === "string" && status.session_id !== sessionId) return "session id";
    if (typeof status.size_bytes === "number" && status.size_bytes !== size) return "file size";
    if (typeof status.part_size === "number" && status.part_size !== partSize) return "part size";
    if (typeof status.total_parts === "number" && status.total_parts !== totalParts) return "part count";
    // A finished session takes no more parts; its file already exists.
    if (status.status === "complete") return "the session is already complete";
    return null;
}

/**
 * Upload every part not already stored, then finalize the object.
 *
 * Parts already present server-side are skipped, so this doubles as the resume
 * path: an interrupted upload re-runs and only transfers what is missing.
 */
export async function uploadMultipart(opts: MultipartOptions): Promise<UploadedFile> {
    const { client, filePath, size, resumable, bar } = opts;
    const partSize = resumable.part_size;
    const totalParts = resumable.total_parts;
    const verify = opts.verify !== false;

    // The file as it is now. Every part is read when it is sent, so a rewrite
    // in the middle of the upload would otherwise be stored as old parts
    // followed by new ones, and called a success.
    const before = fileIdentity(filePath);
    if (before.size !== size) {
        throw new FileChangedDuringUploadError(filePath, `it is ${before.size} bytes, the upload was opened for ${size}`);
    }

    // Ask the server which parts it already has
    let uploaded = new Set<number>();
    let mismatch: string | null = null;
    try {
        const status = await client.get<StatusResponse>(resumable.status_url);
        // Before any byte is sent: the server's own record of this session
        // must be for this file and this part plan.
        mismatch = statusMismatch(status, opts.sessionId, size, partSize, totalParts);
        uploaded = new Set(status.uploaded_parts ?? []);
        if (uploaded.size > 0) {
            debug(`Resuming upload: ${uploaded.size}/${totalParts} parts already stored`);
            if (bar) bar.update(Math.min(status.bytes_uploaded, size));
        }
    } catch (err) {
        // A missing/expired session just means we start from part 1
        debug(`Could not read upload status: ${(err as Error).message}`);
        if (opts.resumed && err instanceof ApiError && err.status === 404) mismatch = "the server has no such session for this account";
    }
    if (mismatch) throw new UploadSessionMismatchError(mismatch);

    const missing: number[] = [];
    for (let n = 1; n <= totalParts; n++) {
        if (!uploaded.has(n)) missing.push(n);
    }

    // The whole file's SHA-256, read in order alongside the part uploads
    // (parts go out of order and in parallel, and a resume skips the parts
    // already stored, so it cannot be built from the parts themselves). Sent
    // with complete for the server to compare with what it stored. A second
    // read of a file being uploaded costs far less than the network transfer
    // it runs beside.
    const digest = sha256File(filePath);
    digest.catch(() => {}); // observed below; never an unhandled rejection

    const limiter = new PartLimiter(opts.concurrency);
    const file = sourceFile(filePath);
    let firstError: Error | null = null;
    // SHA-256 of the bytes each part actually carried in this run, so a
    // change-time-only change can be checked against what was sent.
    const sentPartHashes = new Map<number, string>();

    async function sendPart(partNumber: number): Promise<void> {
        await limiter.acquire();
        try {
            if (firstError) return; // another part already failed; stop early

            const start = (partNumber - 1) * partSize;
            const end = Math.min(start + partSize, size);
            const data = new Uint8Array(await file.slice(start, end).arrayBuffer());

            // A Uint8Array body is replayable, so the client's 5xx/429 retries
            // apply here - unlike the single streamed PUT.
            const res = await client.request<PartResponse>(`${resumable.part_upload_url}/${partNumber}`, {
                method: "PUT",
                rawBody: data,
                headers: { "Content-Length": String(data.byteLength), ...opts.headers },
                // As long as a whole file may take. The parts share one line,
                // from the first one on when they all go at once, and 30 MB
                // do not get through a slow line in the time of a short call.
                timeout: getLongTimeout(600_000),
            });

            if (!res.ok) {
                const err = res.data as unknown as { error?: string };
                throw new Error(err?.error ?? `Part ${partNumber} failed: HTTP ${res.status}`);
            }

            if (verify && res.data.etag && !res.data.already_uploaded) {
                // S3-style multipart returns the part's MD5 as its ETag, but
                // R2's Workers binding returns an opaque token instead. Verify
                // only when the value is actually an MD5, so this never raises
                // a false alarm against a backend that uses another format.
                const remote = normalizeEtag(res.data.etag);
                if (/^[0-9a-f]{32}$/.test(remote)) {
                    const local = new Bun.CryptoHasher("md5").update(data).digest("hex");
                    if (remote !== local) {
                        throw new Error(
                            `Integrity check failed on part ${partNumber}: server stored ${remote}, expected ${local}`,
                        );
                    }
                    debug(`Part ${partNumber} verified (md5 ${local})`);
                } else {
                    debug(`Part ${partNumber} etag is opaque - skipping per-part verification`);
                }
            }

            sentPartHashes.set(partNumber, new Bun.CryptoHasher("sha256").update(data).digest("hex"));
            if (bar) bar.update(data.byteLength);
            debug(`Part ${partNumber}/${totalParts} stored${res.data.already_uploaded ? " (already present)" : ""}`);
        } catch (err) {
            firstError ??= err as Error;
        } finally {
            limiter.release();
        }
    }

    // The multipart upload in R2 and its object key have to exist before parts
    // can go side by side: several parts racing into that would each create one
    // of their own. Either init has done it (`parallel_parts`), or a part that
    // is stored already did, or the first part does it now, alone.
    const prepared = uploaded.size > 0 || (!opts.resumed && resumable.parallel_parts === true);
    if (!prepared && missing.length > 0) {
        await sendPart(missing.shift()!);
        if (firstError) throw firstError;
    }
    await Promise.all(missing.map(sendPart));
    if (firstError) throw firstError;

    const sha256 = await digest;
    // After the last part was read and the digest finished: any write since
    // the upload began shows up here, and the session is dropped rather
    // than completed.
    const after = fileIdentity(filePath);
    let change = identityChange(before, after);
    if (change && isChangeTimeOnly(before, after)) {
        change = await changeTimeOnlyVerdict();
    }
    if (change) {
        await client.request(`/api/upload/${encodeURIComponent(opts.sessionId)}`, { method: "DELETE", headers: opts.headers })
            .catch((err: Error) => debug(`Could not abort upload session: ${err.message}`));
        throw new FileChangedDuringUploadError(filePath, change);
    }

    /**
     * Only the change time moved: read the file again and keep the upload
     * when its bytes are still exactly the ones sent. Costs one extra read of
     * the file, and only in this case. Every part must have been sent in
     * this run (parts stored by an earlier run cannot be compared), each
     * part must hash as it did when it was sent, the whole file must hash as
     * the digest that goes with complete, and nothing may have changed
     * during the check. Returns why the upload must stop, or null.
     */
    async function changeTimeOnlyVerdict(): Promise<string | null> {
        const ctimeChanged = "its change time changed";
        if (uploaded.size > 0) return `${ctimeChanged}, and parts sent by an earlier run cannot be checked again`;
        debug(`${filePath}: only the change time moved during the upload; comparing its contents with what was sent`);
        let now: { whole: string; parts: Map<number, string> };
        try {
            now = await hashFileParts(filePath, size, partSize, new Set(sentPartHashes.keys()));
        } catch (err) {
            return `${ctimeChanged}, and it could not be read again (${(err as Error).message})`;
        }
        const again = fileIdentity(filePath);
        if (identityChange(after, again)) return "it changed again while it was being checked";
        if (sentPartHashes.size !== totalParts) return `${ctimeChanged}, and not every part was sent`;
        for (const [n, h] of sentPartHashes) {
            if (now.parts.get(n) !== h) return `its contents changed (part ${n} differs from what was sent)`;
        }
        if (now.whole !== sha256) return "its contents changed";
        debug(`${filePath}: contents unchanged (metadata only); completing the upload`);
        return null;
    }

    const completeRes = await client.request<CompleteResponse>(resumable.complete_url, {
        method: "POST",
        headers: { ...opts.headers, [SHA256_HEADER]: sha256 },
    });
    if (!completeRes.ok) {
        const err = completeRes.data as unknown as { error?: string; code?: string };
        const message = err?.error ?? `Completing upload failed: HTTP ${completeRes.status}`;
        if (completeRes.status === 404 && err?.code === "upload_session_gone") throw new UploadSessionGoneError(message);
        if (completeRes.status === 409 && message === VERSION_CONFLICT) throw new ApiError(message, 409);
        throw new Error(message);
    }
    return completeRes.data.file;
}

/** What `upload/init` answers with, as far as the session goes. */
export interface SessionInit {
    session_id: string;
    upload_url: string;
    resumable: ResumableInfo | null;
}

export interface ResumableUploadOptions {
    client: DosyaClient;
    filePath: string;
    size: number;
    dest: UploadDestination;
    /**
     * Send the file in one request, without a session. Set for a small file.
     * Null when it needs a session after all.
     */
    oneRequest?: () => Promise<UploadedFile | null>;
    /** Open a new session (POST /api/upload/init, with any slot waiting). */
    init: () => Promise<SessionInit>;
    /** Part concurrency, extra headers and per-part verification for the multipart path. */
    multipart: Pick<MultipartOptions, "concurrency" | "headers" | "verify">;
    /** A fresh progress bar per attempt, or null for none. */
    makeBar?: () => FileProgress | null;
}

/**
 * Open or resume an upload session for one file and, when the server chose
 * multipart, upload it. The single-PUT case is left to the caller (it
 * streams, and each caller retries it its own way): `{ uploadUrl }` comes
 * back instead of a file.
 *
 * A small file goes up in one request (`oneRequest`) and opens no session,
 * unless an earlier run left one it can resume.
 *
 * The sidecar life cycle lives here so every caller gets the same answers:
 * - saved before the first byte, so an interrupt can resume;
 * - a resumed session the server no longer has (expired), or whose record
 *   describes another upload, is dropped and the file is uploaded once more
 *   through a fresh session - nothing was sent to the dead one, because
 *   uploadMultipart checks the status before the first part;
 * - so is one whose parts the server has thrown away, which shows only when it
 *   is completed. When that happens to a fresh session, its sidecar goes and
 *   the error is the answer: one new start per run;
 * - a file that changed during the upload loses its sidecar too: its parts
 *   are of no use to the next attempt;
 * - removed after success.
 */
export async function runResumableUpload(opts: ResumableUploadOptions): Promise<{ file: UploadedFile } | { uploadUrl: string }> {
    const { client, filePath, size, dest } = opts;
    for (let fresh = false; ; fresh = true) {
        let discarded: DiscardedUploadSession | null = null;
        const resumed = fresh ? null : loadUploadSession(filePath, size, client.apiBase, dest, (d) => { discarded = d; });
        if (discarded) await abandonDiscardedSession(client, filePath, discarded, opts.multipart.headers);
        let session: SessionInit;
        if (resumed) {
            debug(`Reusing upload session ${resumed.session_id} for ${dest.file_name}`);
            session = { session_id: resumed.session_id, upload_url: `/api/upload/${resumed.session_id}`, resumable: resumed.resumable };
        } else {
            const file = opts.oneRequest ? await opts.oneRequest() : null;
            if (file) return { file };
            session = await opts.init();
            if (session.resumable) saveUploadSession(filePath, makeSidecar(filePath, session.session_id, size, session.resumable, dest));
        }
        if (!session.resumable) return { uploadUrl: session.upload_url };

        const bar = opts.makeBar ? opts.makeBar() : null;
        try {
            const file = await uploadMultipart({
                client, filePath, size, sessionId: session.session_id, resumable: session.resumable,
                bar, resumed: resumed !== null, ...opts.multipart,
            });
            bar?.finish();
            removeUploadSession(filePath);
            return { file };
        } catch (err) {
            bar?.clear();
            const gone = err instanceof UploadSessionGoneError;
            if (gone) removeUploadSession(filePath);
            if (resumed && (gone || err instanceof UploadSessionMismatchError)) {
                debug(`${err.message}; starting a new upload for ${dest.file_name}`);
                removeUploadSession(filePath);
                continue;
            }
            if (err instanceof FileChangedDuringUploadError) removeUploadSession(filePath);
            // Anything else keeps the sidecar: the next run resumes.
            throw err;
        }
    }
}
