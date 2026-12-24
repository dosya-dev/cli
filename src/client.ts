import { debug } from "./output";
import { ApiError, AuthError, MaintenanceError, NetworkError, httpErrorMessage } from "./errors";
import { getRequestTimeout } from "./runtime";
import { howToLogIn } from "./config";
import { DEVICE_ID_HEADER, getDeviceId } from "./device-id";
import { loadBookmark, saveBookmark, newerBookmark, isWellFormedBookmark } from "./bookmark-store";
import { assertSecureApiBase } from "./api-base";

export { ApiError, AuthError, MaintenanceError, NetworkError };

/** The work a request belongs to was called off (see DosyaClient.whileNot). */
export class CalledOffError extends Error {
    constructor() { super("not done: this was called off"); this.name = "CalledOffError"; }
}

/** Build a client that honours the global `--timeout` flag. */
export function createClient(apiBase: string, apiKey: string): DosyaClient {
    return new DosyaClient(apiBase, apiKey, getRequestTimeout(), { persistBookmark: true });
}

export interface ApiResponse<T = unknown> {
    ok: boolean;
    status: number;
    data: T;
    headers: Headers;
    /** Set on a refusal of a repeat: see ApiError.repeated. */
    repeated?: boolean;
}

interface RequestOptions {
    method?: string;
    body?: unknown;
    rawBody?: ReadableStream | ArrayBuffer | Uint8Array;
    headers?: Record<string, string>;
    timeout?: number;
    /** Ends the request in place of `timeout`, for a caller that measures silence instead. */
    signal?: AbortSignal;
    redirect?: RequestRedirect;
    /**
     * For a POST that must not be carried out twice, a mail for instance. It
     * gets a connection of its own, see `keepalive` in request(). Every DELETE
     * has one anyway.
     */
    once?: boolean;
}

const RETRY_DELAYS = [1000, 3000, 8000];

/** A non-2xx response's body, normalized. */
interface ErrorData {
    error?: string;
    /** The server's machine code, from `code` or else `error_code`. */
    code?: string;
    /** The server's `error_code` (or the one inferred by errorCodeOf). */
    error_code?: string;
    raw?: Record<string, unknown>;
}

/** Stable code for the per-member concurrent upload-session ceiling. */
export const CONCURRENT_UPLOAD_LIMIT = "concurrent_upload_limit";

/**
 * The server's `error_code` for an error body, or one inferred for an answer
 * that predates it.
 *
 * Servers deployed before the code existed refuse a full upload-slot budget
 * with HTTP 400 (409 in some builds) and only the sentence "You have N
 * uploads in progress". That answer means "wait", not "never", so it gets
 * the same code the current server sends; matching the sentence is confined
 * to this one fallback, and only for a body that carries no code at all.
 */
export function errorCodeOf(status: number, body: Record<string, unknown> | null, message: string): string | undefined {
    if (typeof body?.error_code === "string" && body.error_code) return body.error_code;
    if (typeof body?.code === "string" && body.code) return undefined;
    if ((status === 400 || status === 409 || status === 429) && /\buploads? in progress\b/i.test(message)) {
        return CONCURRENT_UPLOAD_LIMIT;
    }
    return undefined;
}

/**
 * The machine code of a normalized error body: `error_code` (the upload
 * gates), else `code` (the platform switch). One reader for every path that
 * turns a response into an ApiError, so the same body never carries a code
 * on one path and none on another.
 */
export function apiErrorCode(data: unknown): string | undefined {
    const d = data as { error_code?: unknown; code?: unknown } | null | undefined;
    if (typeof d?.error_code === "string" && d.error_code) return d.error_code;
    if (typeof d?.code === "string" && d.code) return d.code;
    return undefined;
}

/**
 * Whether an error is the "every upload slot is taken, wait" refusal. Shared
 * by `dosya upload` and sync, which used to read the code differently: sync
 * looked at `error_code` alone and failed outright on a body that carried
 * only `code`.
 */
export function isUploadSlotLimit(err: unknown): boolean {
    return err instanceof ApiError && err.code === CONCURRENT_UPLOAD_LIMIT;
}

/** What the server says to an upload that names a version the file is not at any more. */
export const VERSION_CONFLICT = "version_conflict";

/** Whether an upload was refused because the file has a newer version than the one it was made from. */
export function isVersionConflict(err: unknown): boolean {
    return err instanceof ApiError && err.status === 409 && err.message === VERSION_CONFLICT;
}

const MAX_RETRY_AFTER_MS = 60_000;

const MAX_REDIRECTS = 5;

/**
 * fetch that follows a redirect by itself, and takes only the caller's own
 * headers to another origin. fetch drops nothing but the credentials it knows:
 * the id of this installation went along to wherever a redirect pointed. What
 * is no plain read does not leave the origin at all, the redirect is then the
 * answer.
 */
async function fetchFollowing(url: string, init: RequestInit, callerHeaders: Record<string, string> = {}): Promise<Response> {
    // fetch refuses a redirect of a stream by itself.
    if (init.redirect !== "follow" || init.body instanceof ReadableStream) return fetch(url, init);
    let next = { ...init, redirect: "manual" as const };
    for (let hop = 0; ; hop++) {
        const response = await fetch(url, next);
        const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
        if (location === null) return response;
        const target = new URL(location, url);
        const reads = next.method === "GET" || next.method === "HEAD";
        const becomesGet = !reads && (response.status === 303 || (response.status < 303 && next.method === "POST"));
        const leaves = target.origin !== new URL(url).origin;
        if (leaves && !reads && !becomesGet) return response;
        await response.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new NetworkError("Too many redirects.");
        if (becomesGet) {
            const { "Content-Type": _type, ...headers } = next.headers as Record<string, string>;
            next = { ...next, method: "GET", headers, body: undefined };
        }
        if (leaves) next = { ...next, headers: callerHeaders };
        url = target.href;
    }
}

/**
 * Methods that are safe to replay after a 5xx or a transport error.
 *
 * POST is excluded because it creates resources (an invite retried three times
 * sends three invites). DELETE is excluded because this API treats a second
 * DELETE on a file as "permanently delete" - replaying a soft delete that
 * actually succeeded would destroy the file.
 */
const RETRYABLE_METHODS = new Set(["GET", "HEAD", "PUT"]);

/** Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: string | null): number | null {
    if (!value) return null;

    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }

    const date = Date.parse(value);
    if (!Number.isNaN(date)) {
        return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
    }

    return null;
}

export class DosyaClient {
    /** The configured API origin. Readable so callers can pin resume URLs to it. */
    readonly apiBase: string;
    private apiKey: string;
    private defaultTimeout: number;

    /**
     * Latest D1 bookmark from the API. Echoing it back keeps our reads at least
     * as fresh as our own last write, now that reads can be served by a replica.
     * Request state, not a credential. With `persistBookmark` (the CLI's own
     * clients, via createClient) it is also carried between runs - see
     * ./bookmark-store.ts for why one process is not enough.
     */
    private d1Bookmark: string | null = null;
    private readonly persistBookmark: boolean;
    /** When requests began to end in server errors or without an answer; null once one is answered. */
    private awaySince: number | null = null;
    /** Whether the API has answered this client at all. */
    private answered = false;

    constructor(apiBase: string, apiKey: string, defaultTimeout = 30_000, opts: { persistBookmark?: boolean } = {}) {
        // Before anything can send the key: every request carries it.
        assertSecureApiBase(apiBase);
        this.apiBase = apiBase.replace(/\/$/, "");
        this.apiKey = apiKey;
        this.defaultTimeout = defaultTimeout;
        this.persistBookmark = opts.persistBookmark === true;
        if (this.persistBookmark) this.d1Bookmark = loadBookmark(this.apiBase);
    }

    /**
     * This client for one piece of work that can be called off: once `over`
     * says so, every further request throws `CalledOffError` unsent.
     */
    whileNot(over: () => boolean): DosyaClient {
        const bound = Object.create(this) as DosyaClient;
        bound.request = async <T>(path: string, opts?: RequestOptions) => {
            if (over()) throw new CalledOffError();
            return this.request<T>(path, opts);
        };
        return bound;
    }

    /** The bookmark this client sends; exposed for tests. */
    get bookmark(): string | null {
        return this.d1Bookmark;
    }

    /**
     * For how long the API has answered nothing but server errors, or not at
     * all, in milliseconds. A refusal is an answer. While the API has not
     * answered this client once, nobody knows how long it has been like that:
     * Infinity.
     */
    awayFor(): number {
        if (this.awaySince === null) return 0;
        return this.answered ? Date.now() - this.awaySince : Infinity;
    }

    /**
     * Keep the newest bookmark seen. Parallel requests can answer out of
     * order, and an older bookmark must not replace a newer one.
     */
    private noteBookmark(value: string | null): void {
        if (!value || !isWellFormedBookmark(value)) return;
        const next = newerBookmark(this.d1Bookmark, value);
        if (next === this.d1Bookmark) return;
        this.d1Bookmark = next;
        if (this.persistBookmark && next) saveBookmark(this.apiBase, next);
    }

    /**
     * Only attach credentials to the configured API host, so a redirect or a
     * server-supplied absolute URL can never exfiltrate the API key.
     */
    private isSameOrigin(url: string): boolean {
        try {
            return new URL(url).origin === new URL(this.apiBase).origin;
        } catch {
            return false;
        }
    }

    /**
     * Extract the best available error message from a non-2xx response and
     * normalize it to `{ error }`. The server's JSON `error` always wins; a
     * bare or non-JSON body falls back to a human-readable status message, and a
     * non-JSON body on a 4xx also hints that the API base may be wrong (the
     * classic "pointed at dosya.dev instead of api.dosya.dev → 404 HTML" trap).
     */
    private async errorData(response: Response): Promise<ErrorData> {
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
            const body = await response.json().catch(() => null) as Record<string, unknown> | null;
            const error = typeof body?.error === "string" ? body.error.trim() : "";
            // Some answers have the code in `error` and the sentence for
            // people in `message` (a locked backup, for one).
            const sentence = typeof body?.message === "string" ? body.message.trim() : "";
            const errorIsCode = sentence !== "" && /^[a-z]+(_[a-z]+)+$/.test(error);
            const msg = errorIsCode ? sentence : error;
            const errorCode = errorCodeOf(response.status, body, msg);
            // `code` and `error_code` are the same thing under two names: the
            // platform switch answers with `code`, the upload gates with
            // `error_code`. Both are kept so every reader finds the one it
            // looks for - dropping `error_code` here is what stopped the
            // upload commands from ever waiting for a free upload slot.
            const code = typeof body?.code === "string" ? (body.code as string) : errorCode ?? (errorIsCode ? error : undefined);
            return {
                ...(msg ? { error: msg } : {}),
                ...(code ? { code } : {}),
                ...(errorCode ? { error_code: errorCode } : {}),
                ...(body ? { raw: body } : {}),
            };
        }
        await response.body?.cancel().catch(() => {});
        const base = httpErrorMessage(response.status);
        if (response.status >= 400 && response.status < 500) {
            return { error: `${base} (the API returned a non-JSON response - check DOSYA_API_BASE, currently ${this.apiBase})` };
        }
        return { error: base };
    }

    async request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
        const url = path.startsWith("http") ? path : `${this.apiBase}${path}`;
        const method = (opts.method ?? "GET").toUpperCase();

        const headers: Record<string, string> = { ...opts.headers };
        if (this.isSameOrigin(url)) {
            headers["Authorization"] = `Bearer ${this.apiKey}`;
            headers["X-Dosya-Client"] = "cli";
            // Only /api/sync/commit reads this today, but it is attached here
            // rather than at that one call site: the header identifies the
            // installation, not the endpoint, and a per-call-site attachment is
            // how the desktop app ended up with two upload paths that omit it.
            // Same-origin only - the id belongs to dosya.dev's tables and has no
            // business travelling to a redirect target.
            headers[DEVICE_ID_HEADER] = getDeviceId();
            if (this.d1Bookmark) headers["X-D1-Bookmark"] = this.d1Bookmark;
        } else {
            debug(`Omitting credentials for cross-origin request to ${url}`);
            // Credentials are withheld off-origin, but a request body is not a
            // credential and must not travel either: a cross-origin PUT whose
            // body is a local file would exfiltrate that file to whoever owns
            // the URL. No legitimate CLI flow sends a body off the API origin,
            // so refuse rather than stream the bytes.
            if (opts.rawBody !== undefined || opts.body !== undefined) {
                throw new Error(`Refusing to send a request body cross-origin to ${url}`);
            }
        }

        let fetchBody: BodyInit | undefined;
        const isStreamBody = opts.rawBody instanceof ReadableStream;

        if (opts.rawBody) {
            fetchBody = opts.rawBody as BodyInit;
            headers["Content-Type"] ??= "application/octet-stream";
        } else if (opts.body !== undefined) {
            fetchBody = JSON.stringify(opts.body);
            headers["Content-Type"] = "application/json";
        }

        const timeoutMs = opts.timeout ?? this.defaultTimeout;
        let lastError: Error | null = null;

        // A ReadableStream body can only be consumed once, so it can never be
        // resent. A non-idempotent method may only be replayed when the server
        // tells us it did not process the request (429) - never after a 5xx or
        // a transport error, where the write may well have landed.
        const canResend = !isStreamBody;
        const canReplay = canResend && RETRYABLE_METHODS.has(method);
        const maxRetries = RETRY_DELAYS.length;
        // A try ended without telling whether the server did what it asked.
        let unsure = false;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                debug(`${method} ${url} (attempt ${attempt + 1})`);

                const response = await fetchFollowing(url, {
                    method,
                    headers,
                    body: fetchBody,
                    // The check above knows only the first address. A file in
                    // memory would be sent on to wherever a redirect points; a
                    // stream cannot be, fetch refuses that by itself.
                    redirect: opts.redirect ?? (opts.rawBody && !isStreamBody ? "manual" : "follow"),
                    // When a connection that was used before drops, Bun sends
                    // the request again by itself, a DELETE and a POST too. It
                    // never does so on a new connection.
                    ...(method === "DELETE" || opts.once ? { keepalive: false } : {}),
                    signal: opts.signal ?? AbortSignal.timeout(timeoutMs),
                }, opts.headers);

                debug(`${method} ${url} → ${response.status}`);

                if (this.isSameOrigin(response.url || url)) this.noteBookmark(response.headers.get("x-d1-bookmark"));
                if (response.status < 500) {
                    this.awaySince = null;
                    this.answered = true;
                } else this.awaySince ??= Date.now();

                // Auth errors - never retry. A 401 almost always means the key
                // is bad, so the re-auth hint is the most useful thing to say. A
                // 403 carries a specific reason (plan limit, forced 2FA, disabled
                // password login, missing permission…) - surface the server's
                // message instead of hiding it behind a generic string.
                if (response.status === 401) {
                    await response.body?.cancel().catch(() => {});
                    throw new AuthError(`Authentication failed. ${howToLogIn()}`, 401);
                }
                if (response.status === 403) {
                    const { error } = await this.errorData(response);
                    throw new AuthError(error || httpErrorMessage(403), 403);
                }

                // Rate limited. The request was rejected, not processed, so
                // this is safe to replay for any method.
                if (response.status === 429 && canResend && attempt < maxRetries) {
                    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
                    const waitMs = retryAfter ?? RETRY_DELAYS[attempt];
                    lastError = new NetworkError("Rate limited by the server.");
                    debug(`Rate limited (429). Waiting ${waitMs}ms before retry...`);
                    await response.body?.cancel().catch(() => {});
                    await Bun.sleep(waitMs);
                    continue;
                }

                // Other client errors - surface the server's message, or a clear
                // status-based fallback, never a bare "Unknown error".
                if (response.status >= 400 && response.status < 500) {
                    const data = await this.errorData(response) as T;
                    return { ok: false, status: response.status, data, headers: response.headers, repeated: unsure };
                }

                // A gated surface (e.g. the CLI) switched off by an admin
                // "platform switch" answers 503 with a structured body. Read it
                // once here, before the generic 5xx retry, so a paused surface
                // fails fast instead of burning three retries against a switch
                // that will not flip back within this process's lifetime. When
                // it is a 503 for some other reason, the parsed result is
                // reused below instead of reading the body a second time (a
                // Response body can only be consumed once).
                let maintenanceCheck: ErrorData | null = null;
                if (response.status === 503) {
                    maintenanceCheck = await this.errorData(response);
                    if (maintenanceCheck.code === "surface_disabled" || maintenanceCheck.error_code === "surface_disabled") {
                        const raw = maintenanceCheck.raw ?? {};
                        const surface = typeof raw.surface === "string" ? raw.surface : "cli";
                        const message = typeof raw.message === "string" ? raw.message : null;
                        throw new MaintenanceError(surface, message, raw);
                    }
                }

                // Retry 5xx where the method allows it
                if (response.status >= 500 && canReplay && attempt < maxRetries) {
                    unsure = true;
                    lastError = new Error(`Server error: ${response.status}`);
                    debug(`Retrying in ${RETRY_DELAYS[attempt]}ms...`);
                    if (!maintenanceCheck) await response.body?.cancel().catch(() => {});
                    await Bun.sleep(RETRY_DELAYS[attempt]);
                    continue;
                }

                // A 5xx we won't retry further - normalize to a clear message too.
                if (response.status >= 500) {
                    const data = (maintenanceCheck ?? await this.errorData(response)) as T;
                    return { ok: false, status: response.status, data, headers: response.headers };
                }

                const contentType = response.headers.get("content-type") ?? "";
                let data: T;
                if (contentType.includes("application/json")) {
                    data = await response.json() as T;
                } else {
                    // For binary responses (downloads), return the response itself
                    data = response as unknown as T;
                }

                return { ok: response.ok, status: response.status, data, headers: response.headers };
            } catch (err) {
                // Re-throw typed errors immediately
                if (err instanceof AuthError) throw err;
                if (err instanceof MaintenanceError) throw err;
                this.awaySince ??= Date.now();

                // Classify the error
                if (err instanceof DOMException && err.name === "TimeoutError") {
                    lastError = new NetworkError(
                        `Request timed out after ${Math.round(timeoutMs / 1000)}s. Check your connection or try again.`,
                    );
                } else if (err instanceof TypeError && (err.message.includes("fetch") || err.message.includes("connect"))) {
                    lastError = new NetworkError(
                        `Cannot reach ${this.apiBase}. Check your internet connection.`,
                        { cause: err },
                    );
                } else {
                    lastError = err as Error;
                }

                // A transport error gives no proof the server didn't act, so
                // only idempotent methods may be replayed.
                if (canReplay && attempt < maxRetries) {
                    unsure = true;
                    debug(`Request error: ${lastError.message}. Retrying in ${RETRY_DELAYS[attempt]}ms...`);
                    await Bun.sleep(RETRY_DELAYS[attempt]);
                    continue;
                }
                break;
            }
        }

        throw lastError ?? new NetworkError("Request failed after retries.");
    }

    /** Unwrap a response, turning a non-2xx into a typed ApiError. */
    private unwrap<T>(res: ApiResponse<T>): T {
        if (!res.ok) {
            const err = res.data as { error?: string };
            const msg = typeof err?.error === "string" && err.error.trim() ? err.error.trim() : httpErrorMessage(res.status);
            throw new ApiError(msg, res.status, apiErrorCode(res.data), res.repeated);
        }
        return res.data;
    }

    async get<T = unknown>(path: string): Promise<T> {
        return this.unwrap(await this.request<T>(path));
    }

    async post<T = unknown>(path: string, body?: unknown): Promise<T> {
        return this.unwrap(await this.request<T>(path, { method: "POST", body }));
    }

    async put<T = unknown>(path: string, body?: unknown): Promise<T> {
        return this.unwrap(await this.request<T>(path, { method: "PUT", body }));
    }

    async del<T = unknown>(path: string): Promise<T> {
        return this.unwrap(await this.request<T>(path, { method: "DELETE" }));
    }
}
