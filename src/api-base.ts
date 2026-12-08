/**
 * Every request the CLI makes to the API carries the API key as a bearer
 * token, so the base URL has to be HTTPS. Plain http:// would send the whole
 * key in cleartext to the host and to anyone on the path (security report
 * 2026-12-08, ct_D1cQ). The one exception is this machine: a local dev API
 * (apps/api on :4322, wrangler on :8788) never leaves the loopback interface.
 *
 * dosya-java applies the same rule (DosyaClientOptions.baseUrl). This version
 * parses the URL instead of comparing prefixes, so http://localhost.evil.com
 * and http://127.0.0.1@evil.com are not mistaken for loopback.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `base` is not a safe place to send an API key, or null when it is. */
export function insecureApiBaseReason(base: string): string | null {
    let url: URL;
    try {
        url = new URL(base);
    } catch {
        return `API base is not a valid URL: ${JSON.stringify(base)}`;
    }
    if (url.protocol === "https:") return null;
    if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
    return `API base must use HTTPS (got ${url.protocol}//${url.host}). ` +
        "Your API key is sent with every request; over plain HTTP anyone on the network path could read it. " +
        "http:// is accepted only for localhost and 127.0.0.1.";
}

/** Throw when `base` would send the API key in cleartext. */
export function assertSecureApiBase(base: string): void {
    const reason = insecureApiBaseReason(base);
    if (reason) throw new Error(reason);
}
