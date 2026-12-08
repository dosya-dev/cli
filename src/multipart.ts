import { existsSync, readFileSync, writeFileSync, unlinkSync, renameSync, statSync } from "fs";
import type { DosyaClient } from "./client";
import type { FileProgress } from "./progress";
import { debug } from "./output";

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
 * Whether a resume URL stays on the API's own origin.
 *
 * Resolved the same way the client will resolve it: a value that does not start
 * with "http" is a relative path on `apiBase`, anything else must share its
 * origin. This mirrors DosyaClient.request so the two cannot disagree about what
 * counts as same-origin.
 */
function sameOriginUrl(url: string, apiBase: string): boolean {
    const resolved = url.startsWith("http") ? url : `${apiBase}${url}`;
    try {
        return new URL(resolved).origin === new URL(apiBase).origin;
    } catch {
        return false;
    }
}

/**
 * Load a resumable session for this exact file.
 *
 * Size and mtime must both match - resuming against edited content would
 * assemble a corrupt object from parts of two different files.
 *
 * The resume URLs are also pinned to `apiBase`. A sidecar is a plain file in the
 * target's directory, so a lower-privileged local user who can write that
 * directory - but cannot read the target - could plant one pointing the part,
 * status and complete URLs at a server they control. Trusting those would make
 * the CLI open the target with the victim's authority and stream its bytes to
 * the attacker. The server only ever issues relative `/api/upload/...` URLs, so
 * anything off-origin is forged and the whole sidecar is refused.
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
        const r = sidecar.resumable;
        if (!r || !sameOriginUrl(r.part_upload_url, apiBase)
            || !sameOriginUrl(r.status_url, apiBase)
            || !sameOriginUrl(r.complete_url, apiBase)) {
            debug(`Refusing upload sidecar for ${filePath}: resume URL is not on ${apiBase}`);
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
    try {
        const status = await client.get<StatusResponse>(resumable.status_url);
        uploaded = new Set(status.uploaded_parts ?? []);
        if (uploaded.size > 0) {
            debug(`Resuming upload: ${uploaded.size}/${totalParts} parts already stored`);
            if (bar) bar.update(Math.min(status.bytes_uploaded, size));
        }
    } catch (err) {
        // A missing/expired session just means we start from part 1
        debug(`Could not read upload status: ${(err as Error).message}`);
    }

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
