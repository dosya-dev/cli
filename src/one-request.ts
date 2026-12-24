import { ApiError, apiErrorCode, isUploadSlotLimit, parseRetryAfter, VERSION_CONFLICT, type DosyaClient } from "./client";
import { httpErrorMessage } from "./errors";
import { SHA256_HEADER, type UploadDestination, type UploadedFile } from "./multipart";
import { debug } from "./output";
import { getLongTimeout } from "./runtime";

/**
 * A small file in one request: `PUT /api/upload/file` with the file as the
 * body. It does what `POST /api/upload/init` and the PUT of its session do
 * together, in one round trip instead of two, and it opens no session: there
 * is nothing to resume and nothing to give up afterwards.
 *
 * `dosya upload` and sync both send their small files through here, so the
 * rules of that route are followed in one place. Reading the file and telling
 * whether it changed stay with the caller, because the two judge that
 * differently.
 */

/**
 * The largest file sent this way; an empty one goes this way too. A refusal
 * (no space, no permission, a dead key) reaches the client only after the
 * whole body was sent. For a small file that costs nothing; for 40 MB on a
 * phone line it costs a minute, and init would have said no at once. So
 * everything larger asks init first.
 */
export const ONE_REQUEST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Names one upload. A repeat with the same key is answered with the file the
 * first try stored, instead of storing it a second time.
 */
const KEY_HEADER = "X-Dosya-Idempotency-Key";

/**
 * On every answer of the route, refusals included. A 404 without it comes from
 * a server that has no such route; a 404 with it is the route's own.
 */
const MARKER_HEADER = "X-Dosya-Upload";

/** Waits for an earlier try that is still running before the upload takes a new key. */
const BUSY_WAITS = 2;
/** Keys one upload may use, the first one included, so that it always ends. */
const MAX_KEYS = 3;
/** How long to wait for a running try when the server's own value cannot be read. */
const BUSY_WAIT_MS = 5000;

/**
 * How long one try may take: what any call may, plus the time the bytes need at
 * 1 KB a second, and never more than any whole file. That slow, because sync
 * sends eight changed files at once and each gets an eighth of the line. A try
 * that runs out of time is repeated. With ten minutes for every size, a server
 * that takes the connection and never answers would hold a note of five bytes
 * for 20 minutes: four times the five minutes of silence after which fetch gives
 * up by itself.
 */
const tryLimit = (bytes: number): number => getLongTimeout(Math.min(600_000, 30_000 + bytes));

/**
 * How long the API may be away before init is asked first again. The repeats
 * take a file over a short break. In a long one each file of a folder would wait
 * through them and send its bytes four times: hours for a few thousand files
 * that all end the same way. init sends no bytes and is not repeated, and once
 * it is answered the next file goes in one request again. An API that has not
 * answered once is asked that way from the first file on: `dosya upload` has
 * already waited for it, for the answer about the upload limits.
 */
const PATIENCE_MS = 5 * 60_000;

export interface OneRequestUpload {
    client: DosyaClient;
    dest: UploadDestination;
    /** Refuse the upload when the file on dosya is at another version than this. */
    expectedVersion?: number;
    /** The whole file. In memory, so it can be sent again. */
    bytes: Uint8Array;
    /** SHA-256 of exactly these bytes; the server refuses a body that differs. */
    sha256: string;
    headers?: Record<string, string>;
    /** How long to wait for a free upload slot, per attempt, before giving up. */
    slotWaits: readonly number[];
}

/**
 * Send one file and return what was stored, or null when it has to go in two
 * steps: this server has no such route, takes less in one request than we send,
 * or has been away for long. Any other refusal is final and comes back as the
 * error `init` would give: the slow way would only hear it again.
 *
 * All repeats of one upload carry the same key, so an answer that was lost on
 * the way back never stores the file twice. The client repeats by itself after
 * a 5xx or a lost connection; what is left to do here is to wait for an upload
 * slot, or for an earlier try the server is still busy with. A new key is
 * taken only where the old one cannot serve any more.
 */
export async function sendInOneRequest(upload: OneRequestUpload): Promise<UploadedFile | null> {
    const { client, dest, bytes, sha256, slotWaits } = upload;
    if (client.awayFor() > PATIENCE_MS) return null;
    const query = new URLSearchParams({ workspace_id: dest.workspace_id, file_name: dest.file_name });
    // Left out when there is none: "null" would be read as an id.
    if (dest.folder_id) query.set("folder_id", dest.folder_id);
    if (dest.file_id) query.set("file_id", dest.file_id);
    if (upload.expectedVersion) query.set("expected_version", String(upload.expectedVersion));

    let key = crypto.randomUUID();
    let keys = 1;
    let busyWaits = 0;
    let slotTries = 0;

    for (;;) {
        const res = await client.request<{ file?: UploadedFile; error?: string } | null>(`/api/upload/file?${query}`, {
            method: "PUT",
            rawBody: bytes,
            headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(bytes.byteLength),
                [SHA256_HEADER]: sha256,
                [KEY_HEADER]: key,
                ...upload.headers,
            },
            timeout: tryLimit(bytes.byteLength),
        });
        const { status } = res;
        // Only an answer that names the file is a success: the sign-in page of
        // a hotel's network answers 200, too.
        if (res.ok && res.data?.file?.id) return res.data.file;

        const code = apiErrorCode(res.data);
        if (status === 413 && code === "upload_one_shot_too_large") return null;
        if ((status === 404 || status === 405) && !res.headers.has(MARKER_HEADER)) return null;

        const said = typeof res.data?.error === "string" ? res.data.error.trim() : "";
        const refusal = new ApiError(said || httpErrorMessage(status), status, code);

        if (isUploadSlotLimit(refusal) && slotTries < slotWaits.length) {
            const ms = slotWaits[slotTries++];
            debug(`No upload slot for ${dest.file_name}; waiting ${ms}ms`);
            await Bun.sleep(ms);
            continue;
        }

        const retryAfter = res.headers.get("retry-after");
        const running = status === 409 && retryAfter !== null && !code && said !== VERSION_CONFLICT;
        if (running && busyWaits < BUSY_WAITS) {
            busyWaits++;
            const ms = parseRetryAfter(retryAfter) ?? BUSY_WAIT_MS;
            debug(`An earlier try of ${dest.file_name} is still running on the server; waiting ${ms}ms`);
            await Bun.sleep(ms);
            continue;
        }
        if ((running || code === "idempotency_key_reused") && keys < MAX_KEYS) {
            debug(`Sending ${dest.file_name} again under a new key`);
            keys++;
            key = crypto.randomUUID();
            busyWaits = 0;
            continue;
        }
        throw refusal;
    }
}
