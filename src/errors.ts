/**
 * Typed errors shared by the HTTP client and the output layer.
 *
 * These live in their own module so `output.ts` can map an error to an exit
 * code without importing `client.ts` (which imports `output.ts` for `debug`).
 */

export class AuthError extends Error {
    /**
     * The status that produced it, when there was one.
     *
     * 401 and 403 both mean "refused", but only 401 means the credential is
     * dead. A key turned away by an IP allowlist or an active-hours window is
     * still live, and callers that clean up after a dead key (see
     * `auth logout --revoke`) must not treat the two the same.
     *
     * The exit code follows the same split (output.ts, exitCodeFor): 401 exits
     * 3 (auth failure), 403 exits 5 (forbidden), so a script never answers a
     * missing permission by re-authenticating.
     */
    readonly status?: number;

    constructor(message: string, status?: number) {
        super(message);
        this.name = "AuthError";
        this.status = status;
    }
}

export class NetworkError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "NetworkError";
    }
}

/** Whether the connection dropped before the answer came. Not for a server that was never reached. */
export function connectionDropped(err: unknown): boolean {
    // Bun says it with a plain Error or with a TypeError, which the client wraps.
    const { code } = ((err instanceof NetworkError ? err.cause : err) ?? {}) as { code?: unknown };
    return code === "ECONNRESET" || code === "ConnectionClosed" || code === "EPIPE";
}

/** Whether the server may have done what we asked, although no answer came: a dropped connection, or a time limit. */
export function mayHaveArrived(err: unknown): boolean {
    return connectionDropped(err) || (err instanceof NetworkError && err.cause === undefined);
}

/** A non-2xx response that carried a structured error payload. */
export class ApiError extends Error {
    readonly status: number;

    /**
     * The server's stable `error_code`, when it sent one.
     *
     * A status alone cannot separate "wait, then try again" from "this will
     * never work": `/api/upload/init` answers a workspace's concurrent-upload
     * ceiling with a 400, the same status a blocked file extension gets, and
     * the only thing telling them apart used to be the English sentence.
     * Matching on prose breaks the first time it is reworded, so the retry
     * decision keys off this instead. Undefined for every response that does
     * not carry one, which is most of them.
     */
    readonly code?: string;

    /**
     * This is the answer to a repeat, after a try whose own answer was lost or
     * a server error. That first try may have done the work already, so
     * "nothing to change" can mean "done".
     */
    readonly repeated: boolean;

    constructor(message: string, status: number, code?: string, repeated = false) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
        this.repeated = repeated;
    }
}

/**
 * A gated surface (e.g. the CLI) was switched off by an admin "platform
 * switch". The server answers with HTTP 503 and a structured body; this
 * carries that body through so `index.ts` can print the operator's own
 * `message` instead of a generic one, and `--json` callers get the raw body.
 */
export class MaintenanceError extends Error {
    readonly surface: string;
    readonly body: Record<string, unknown>;

    constructor(surface: string, message: string | null, body: Record<string, unknown>) {
        super(message ?? "Paused for maintenance");
        this.name = "MaintenanceError";
        this.surface = surface;
        this.body = body;
    }
}

/**
 * Human-readable fallback for an HTTP status, used only when the server did not
 * send its own `error` message. The server's message always wins; this exists so
 * that a bare or non-JSON error response never surfaces as "Unknown error" or a
 * cryptic number - the user always gets something they can act on.
 */
export function httpErrorMessage(status: number): string {
    switch (status) {
        case 400: return "Bad request - the server rejected the input (400).";
        case 401: return "Authentication failed: the API key was not accepted (401). Log in again, or check the key you passed.";
        case 402: return "This action requires a paid plan (402).";
        case 403: return "Permission denied. You don't have access to this resource (403).";
        case 404: return "Not found (404).";
        case 405: return "That action isn't allowed here (405).";
        case 408: return "The server timed out waiting for the request (408). Try again.";
        case 409: return "Conflict - the resource's current state prevents this (409).";
        case 410: return "This resource is no longer available (410).";
        case 413: return "Too large (413).";
        case 415: return "Unsupported file or content type (415).";
        case 422: return "The request was rejected as invalid (422).";
        case 423: return "Locked - unlock it first (423).";
        case 429: return "Rate limited - too many requests. Try again shortly (429).";
        case 500: return "Server error (500). Please try again.";
        case 502: return "The server is unreachable right now (502). Please try again.";
        case 503: return "The service is temporarily unavailable (503). Please try again.";
        case 504: return "The server timed out (504). Please try again.";
        default:
            if (status >= 500) return `Server error (${status}). Please try again.`;
            if (status >= 400) return `Request failed (HTTP ${status}).`;
            return `Unexpected response (HTTP ${status}).`;
    }
}
