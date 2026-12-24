import { formatBytes } from "@dosya-dev/shared";
import { ApiError, AuthError, MaintenanceError, NetworkError } from "./errors";

export { formatBytes };

/** Global flags that affect output behavior. Set once at startup. */
let quietMode = false;
let debugMode = false;
let noColorMode = false;
let jsonMode = false;

export function setOutputFlags(flags: { quiet?: boolean; debug?: boolean; noColor?: boolean; json?: boolean }): void {
    if (flags.quiet) quietMode = true;
    if (flags.debug) debugMode = true;
    if (flags.noColor) noColorMode = true;
    if (flags.json) jsonMode = true;
}

/** True when the run was started with --json. */
export function isJsonMode(): boolean {
    return jsonMode;
}

/** Test hook: clear the --json mode set by setOutputFlags. */
export function resetOutputFlagsForTest(): void {
    quietMode = false;
    debugMode = false;
    noColorMode = false;
    jsonMode = false;
}

export function isQuiet(): boolean {
    return quietMode;
}

export function isDebug(): boolean {
    return debugMode;
}

/** True when unicode box/bar glyphs should be replaced with ASCII. */
export function isPlain(): boolean {
    return noColorMode;
}

/**
 * Print a message to stdout (suppressed in quiet mode).
 */
export function log(message: string): void {
    if (!quietMode) console.log(message);
}

/**
 * Print a debug message to stderr (only in debug mode).
 */
export function debug(message: string): void {
    if (debugMode) console.error(`[debug] ${message}`);
}

// ── Live single-line progress (stderr) ──────────────────────────────
//
// Written to stderr so it never corrupts `--json` (stdout) and can be
// redirected independently. On a TTY it rewrites one line in place; when
// piped (e.g. the sync daemon's log file) callers should emit discrete
// milestone lines instead - `progress()` no-ops there so logs stay clean.

let lastProgressWidth = 0;

/** True when stderr is an interactive terminal we can redraw in place. */
export function progressInteractive(): boolean {
    return !quietMode && !!process.stderr.isTTY;
}

/** Redraw the progress line in place (TTY only; no-op otherwise). */
export function progress(message: string): void {
    if (!progressInteractive()) return;
    const width = displayWidth(message);
    const pad = width < lastProgressWidth ? " ".repeat(lastProgressWidth - width) : "";
    process.stderr.write(`\r${message}${pad}`);
    lastProgressWidth = width;
}

/** Finish the in-place progress line with a newline (TTY only). */
export function progressEnd(): void {
    if (progressInteractive() && lastProgressWidth > 0) process.stderr.write("\n");
    lastProgressWidth = 0;
}

/**
 * Terminal column width of a single code point.
 *
 * `String.length` counts UTF-16 units, so CJK text and emoji misreport their
 * width and knock table columns out of alignment.
 */
function charWidth(cp: number): number {
    // Zero-width: combining marks, ZWJ, variation selectors
    if (cp >= 0x0300 && cp <= 0x036f) return 0;
    if (cp === 0x200b || cp === 0x200d) return 0;
    if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
    if (cp < 0x1100) return 1;

    // East Asian Wide / Fullwidth and emoji render as two columns
    if (
        (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
        (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi
        (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana … CJK compatibility
        (cp >= 0x3400 && cp <= 0x4dbf) || // CJK ext A
        (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified
        (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
        (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
        (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
        (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compatibility forms
        (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth forms
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1f64f) || // Misc symbols & pictographs, emoticons
        (cp >= 0x1f680 && cp <= 0x1f6ff) || // Transport symbols
        (cp >= 0x1f900 && cp <= 0x1f9ff) || // Supplemental symbols
        (cp >= 0x20000 && cp <= 0x3fffd) // CJK ext B+
    ) {
        return 2;
    }

    return 1;
}

/** Terminal column width of a string. */
export function displayWidth(text: string): number {
    let width = 0;
    for (const ch of text) width += charWidth(ch.codePointAt(0)!);
    return width;
}

/** Pad to an exact display width (no-op if already wider). */
function padTo(text: string, width: number): string {
    const current = displayWidth(text);
    return current >= width ? text : text + " ".repeat(width - current);
}

/** Truncate to a display width, appending an ellipsis, then pad to exactly `width`. */
function truncateTo(text: string, width: number): string {
    if (width <= 0) return "";
    if (displayWidth(text) <= width) return padTo(text, width);

    const ellipsis = noColorMode ? "..." : "…";
    const ellipsisWidth = displayWidth(ellipsis);
    if (width <= ellipsisWidth) return padTo(ellipsis.slice(0, width), width);

    let out = "";
    let used = 0;
    for (const ch of text) {
        const cw = charWidth(ch.codePointAt(0)!);
        if (used + cw > width - ellipsisWidth) break;
        out += ch;
        used += cw;
    }
    return padTo(out + ellipsis, width);
}

/**
 * Print a table with auto-sized columns, respecting terminal width. With
 * `cut: false` every cell is printed whole, for values that are typed again.
 */
export function printTable(headers: string[], rows: string[][], opts: { cut?: boolean } = {}): void {
    const termWidth = process.stdout.columns || 80;
    const colWidths = headers.map((h, i) => {
        const maxRow = rows.reduce((max, row) => Math.max(max, displayWidth(row[i] ?? "")), 0);
        return Math.max(displayWidth(h), maxRow);
    });

    // If total width exceeds terminal, shrink the widest columns
    const gap = 2; // two-space gap between columns
    const totalGaps = (colWidths.length - 1) * gap;
    const totalWidth = colWidths.reduce((s, w) => s + w, 0) + totalGaps;

    if (totalWidth > termWidth && opts.cut !== false) {
        const available = Math.max(colWidths.length, termWidth - totalGaps);
        const minCol = 8;
        // Shrink columns proportionally, keeping a minimum
        const ratio = available / colWidths.reduce((s, w) => s + w, 0);
        for (let i = 0; i < colWidths.length; i++) {
            colWidths[i] = Math.max(minCol, Math.floor(colWidths[i] * ratio));
        }
    }

    const rule = noColorMode ? "-" : "─";

    console.log(headers.map((h, i) => truncateTo(h, colWidths[i])).join("  "));
    console.log(colWidths.map(w => rule.repeat(w)).join("  "));

    for (const row of rows) {
        console.log(row.map((cell, i) => truncateTo(cell ?? "", colWidths[i])).join("  "));
    }
}

/**
 * Print as JSON (for --json flag).
 */
export function printJson(data: unknown): void {
    console.log(JSON.stringify(data, null, 2));
}

/**
 * Format a unix timestamp as relative time.
 */
export function timeAgo(unix: number): string {
    const diff = Math.floor(Date.now() / 1000) - unix;
    if (diff < 0) return "just now";
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(unix * 1000).toLocaleDateString();
}

/** Exit codes used across the CLI. */
export const EXIT = {
    OK: 0,
    ERROR: 1,
    USAGE: 2,
    AUTH: 3,
    NETWORK: 4,
    /**
     * The credential is live but the role may not do this (HTTP 403). Kept
     * apart from AUTH because a script that answers 3 by re-authenticating
     * would loop on a 403 forever - no new key fixes a missing permission.
     */
    FORBIDDEN: 5,
    /**
     * Some of the work was done and some was not: a `sync run` where part of
     * the files failed or deletions were held back, or a `verify` that found
     * files missing or different. A script must not read this as success,
     * and retrying the same command is the usual answer.
     */
    PARTIAL: 6,
    TEMPFAIL: 75,
} as const;

/** The documented exit code for an error, by its type (and, for AuthError, its status). */
export function exitCodeFor(err: unknown): number {
    // A paused surface is "try again later" whichever command met it. It used
    // to reach here from every command that catches its own errors (verify,
    // ls, sync run) and fall through to 1, so only the top-level handler ever
    // produced the documented 75.
    if (err instanceof MaintenanceError) return EXIT.TEMPFAIL;
    if (err instanceof AuthError) return err.status === 403 ? EXIT.FORBIDDEN : EXIT.AUTH;
    if (err instanceof NetworkError) return EXIT.NETWORK;
    return EXIT.ERROR;
}

/**
 * The JSON object a `--json` run prints on stdout when it fails.
 *
 * A script that asked for JSON parses stdout; a failure that only wrote to
 * stderr left it with an empty document to parse and nothing but the exit
 * code to go on. `exit_code` repeats the process's own code so the object is
 * complete on its own; `code` is the server's error code when it sent one.
 */
export function jsonErrorBody(message: string, exitCode: number, err?: unknown): Record<string, unknown> {
    const body: Record<string, unknown> = { ok: false, error: message, exit_code: exitCode };
    if (err instanceof ApiError && err.code) body.code = err.code;
    if (err instanceof MaintenanceError) {
        body.code = "surface_disabled";
        body.surface = err.surface;
        if (typeof err.body.retry_after === "number") body.retry_after = err.body.retry_after;
    }
    return body;
}

/**
 * How a command that works target by target (rm, star, unstar) ends when
 * some targets failed: the exit code, and the standard failure fields
 * (`ok`, `error`, `exit_code`, `code`...) for its --json object.
 *
 * - Any target refused because the service is paused exits 75, like every
 *   other command: the whole run is worth repeating later, and a job must
 *   not take the pause for a permanent failure.
 * - When nothing succeeded and every failure has the same exit code (all
 *   auth 3, all network 4, all forbidden 5), that code is kept, so a script
 *   can tell them apart as it can for a single-target command.
 * - Anything else is 1.
 *
 * `errors[i]` is the thrown value behind `failures[i]` (undefined for a
 * failure the CLI decided itself).
 */
export function targetFailureOutcome(
    failures: { target: string; error: string }[],
    errors: unknown[],
    done: number,
): { exitCode: number; json: Record<string, unknown> } {
    const codes = failures.map((_, i) => exitCodeFor(errors[i]));
    const pausedAt = errors.findIndex(e => e instanceof MaintenanceError);
    let exitCode: number;
    let lead = 0;
    if (pausedAt >= 0) {
        exitCode = EXIT.TEMPFAIL;
        lead = pausedAt;
    } else if (done === 0 && codes.length > 0 && codes.every(c => c === codes[0])) {
        exitCode = codes[0];
    } else {
        exitCode = EXIT.ERROR;
    }
    const first = failures[lead];
    const message = failures.length === 1
        ? `${first.target}: ${first.error}`
        : `${failures.length} target(s) failed; first: ${first.target}: ${first.error}`;
    return { exitCode, json: jsonErrorBody(message, exitCode, errors[lead]) };
}

/** Print a failure: always to stderr, and with --json also as a JSON object on stdout. */
export function printFailure(message: string, exitCode: number, err?: unknown): void {
    console.error(`error: ${message}`);
    if (jsonMode) console.log(JSON.stringify(jsonErrorBody(message, exitCode, err), null, 2));
}

/**
 * Print an error message and exit.
 */
export function fatal(message: string, code: number = EXIT.ERROR): never {
    printFailure(message, code);
    process.exit(code);
}

/**
 * Print an error and exit with the code that matches its type.
 *
 * Commands must use this rather than `fatal(err.message)` so that auth,
 * permission and network failures keep their documented exit codes (3, 5
 * and 4) instead of collapsing into a generic 1.
 */
export function fatalError(err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    const code = exitCodeFor(err);

    // Message first, then the stack - same ordering as the top-level handler
    printFailure(message, code, err);
    if (debugMode && err instanceof Error && err.stack) {
        console.error(err.stack);
    }
    process.exit(code);
}

/**
 * Print a warning to stderr.
 *
 * Deliberately not gated on `quietMode`: `--quiet` suppresses routine output,
 * and a warning the user asked not to see is a warning that may as well not
 * exist. stderr keeps it clear of `--json` consumers on stdout.
 */
export function warn(message: string): void {
    console.error(`warning: ${message}`);
}
