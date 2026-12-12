import { existsSync, readFileSync, writeFileSync, unlinkSync, renameSync, statSync } from "fs";
import type { DosyaClient } from "./client";
import type { FileProgress } from "./progress";
import { debug } from "./output";
import { ApiError } from "./errors";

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
 * Size and mtime must both match - resuming against edited content would
 * assemble a corrupt object from parts of two different files.
 *
 * A sidecar is a plain file in the target's directory, so anyone who can write
 * that directory - a lower-privileged local user, a collaborator on a shared
 * folder - can plant one. Nothing in it is trusted beyond what
 * resumeStateProblem can tie to this file and to one upload session: URLs off
 * the API's origin would stream the file to another server, and URLs on it
 * but outside the session would make the CLI call another endpoint with the
 * user's key. A sidecar that fails is ignored and the upload starts fresh.
 */
export function loadUploadSession(filePath: string, size: number, apiBase: string, dest: UploadDestination): UploadSidecar | null {
    const p = sidecarPath(filePath);
    if (!existsSync(p)) return null;

    try {
        const sidecar = JSON.parse(readFileSync(p, "utf8")) as UploadSidecar;
        const stat = statSync(filePath);
        if (sidecar.file_size !== size || sidecar.mtime_ms !== Math.floor(stat.mtimeMs)) {
            debug(`Ignoring stale upload sidecar for ${filePath} (file changed)`);
            removeUploadSession(filePath);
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

export function saveUploadSession(filePath: string, sidecar: UploadSidecar): void {
    const tmp = `${sidecarPath(filePath)}.${process.pid}.tmp`;
    try {
        // Owner-only, like the config file: it names a live upload session.
        writeFileSync(tmp, JSON.stringify(sidecar), { mode: 0o600 });
        renameSync(tmp, sidecarPath(filePath));
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        debug(`Could not persist upload session: ${(err as Error).message}`);
    }
}

export function removeUploadSession(filePath: string): void {
    try { unlinkSync(sidecarPath(filePath)); } catch {}
}

export function makeSidecar(filePath: string, sessionId: string, size: number, resumable: ResumableInfo, dest: UploadDestination): UploadSidecar {
    return {
        session_id: sessionId,
        file_size: size,
        mtime_ms: Math.floor(statSync(filePath).mtimeMs),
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

/** What in a status response contradicts the session being resumed, or null. Absent fields are not compared. */
function statusMismatch(status: StatusResponse, sessionId: string, size: number, partSize: number, totalParts: number): string | null {
    if (typeof status.session_id === "string" && status.session_id !== sessionId) return "session id";
    if (typeof status.size_bytes === "number" && status.size_bytes !== size) return "file size";
    if (typeof status.part_size === "number" && status.part_size !== partSize) return "part size";
    if (typeof status.total_parts === "number" && status.total_parts !== totalParts) return "part count";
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

    const limiter = new PartLimiter(opts.concurrency);
    const file = Bun.file(filePath);
    let firstError: Error | null = null;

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

            if (bar) bar.update(data.byteLength);
            debug(`Part ${partNumber}/${totalParts} stored${res.data.already_uploaded ? " (already present)" : ""}`);
        } catch (err) {
            firstError ??= err as Error;
        } finally {
            limiter.release();
        }
    }

    // The first part is what creates the R2 multipart upload and fixes the
    // object key. Racing several parts into that would have them each create a
    // separate MPU, so establish it with one part before fanning out.
    if (missing.length > 0) {
        const [first, ...rest] = missing;
        await sendPart(first);
        if (firstError) throw firstError;
        await Promise.all(rest.map(sendPart));
    }
    if (firstError) throw firstError;

    const completeRes = await client.request<CompleteResponse>(resumable.complete_url, {
        method: "POST",
        headers: opts.headers,
    });
    if (!completeRes.ok) {
        const err = completeRes.data as unknown as { error?: string };
        throw new Error(err?.error ?? `Completing upload failed: HTTP ${completeRes.status}`);
    }
    return completeRes.data.file;
}
