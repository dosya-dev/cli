import { randomInt } from "crypto";
import { join } from "path";
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync, openSync, closeSync, statSync } from "fs";
import { getConfigDir, isConfigDirSafe } from "./config";
import { debug } from "./output";

/**
 * The last D1 bookmark the API returned, kept between CLI runs.
 *
 * Reads can be served by a database replica, and a bookmark is what makes a
 * read at least as fresh as an earlier write. The client echoes it within one
 * process, but every `dosya` command is a new process, so the first read of
 * `dosya sync run` started with no bookmark and could see a replica from
 * before the previous run's uploads. Sync plans deletions from that listing,
 * so a stale one is dangerous (bug report 2026-12-05, issues 1 and 2).
 *
 * A bookmark is request state, not a credential, but it is still written
 * owner-only next to the config. It is only reused for the same API origin
 * and only while recent: an old bookmark is merely useless, never wrong, but
 * there is no point sending one minutes after any write it could cover.
 *
 * In a config dir inside the project the command runs from (configDirProblem)
 * nothing is read or saved: each run then starts without a bookmark.
 */

/** How long a saved bookmark is worth sending. */
export const BOOKMARK_MAX_AGE_MS = 10 * 60_000;

/**
 * The shape D1 bookmarks have (see apps/api/src/lib/db.ts): three 8-hex
 * segments and a 16-64 hex tail. Anything else is ignored, never sent.
 */
const BOOKMARK_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{16,64}$/;

interface Stored {
    api_base: string;
    bookmark: string;
    saved_at: number;
}

export function bookmarkStorePath(): string {
    return join(getConfigDir(), "d1-bookmark.json");
}

export function isWellFormedBookmark(value: unknown): value is string {
    return typeof value === "string" && BOOKMARK_SHAPE.test(value);
}

/**
 * The newer of two bookmarks. D1 bookmarks sort by their characters: the
 * three leading segments are fixed-width hex, so a plain code-unit comparison
 * orders them. `localeCompare` is a collation, not that order, and is not
 * guaranteed to agree with it.
 */
export function newerBookmark(a: string | null, b: string | null): string | null {
    if (!a) return b;
    if (!b) return a;
    return b > a ? b : a;
}

/** A lock older than this was left by a process that died holding it. */
const LOCK_STALE_MS = 5_000;
/** How long a writer waits for the lock before giving up on this save. */
const LOCK_WAIT_MS = 250;

/**
 * Take the store's lock file, or return null when it stays busy. Saving a
 * bookmark is an optimisation, so a busy lock skips one save rather than
 * blocking a command.
 */
function acquireLock(lockPath: string): number | null {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try {
            return openSync(lockPath, "wx", 0o600);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) { unlinkSync(lockPath); continue; }
            } catch { continue; /* released meanwhile */ }
            if (Date.now() > deadline) return null;
            Bun.sleepSync(5);
        }
    }
}

export function loadBookmark(apiBase: string, now = Date.now()): string | null {
    if (!isConfigDirSafe()) return null;
    try {
        const s = JSON.parse(readFileSync(bookmarkStorePath(), "utf8")) as Partial<Stored>;
        if (s.api_base !== apiBase) return null;
        if (typeof s.saved_at !== "number" || now - s.saved_at > BOOKMARK_MAX_AGE_MS || s.saved_at > now + 60_000) return null;
        return isWellFormedBookmark(s.bookmark) ? s.bookmark : null;
    } catch {
        return null;
    }
}

/**
 * Save a bookmark unless the store already holds a newer one.
 *
 * Several `dosya` processes share this file, and each only knows the newest
 * bookmark IT has seen: a slow answer reaching one process after another
 * process saved a later bookmark used to overwrite it with the older one,
 * and the next run read from a replica behind its own writes. The read, the
 * comparison and the write happen under a lock file so two writers cannot
 * interleave between them; the write itself is a rename, so a reader never
 * sees half a file. Returns whether it wrote.
 */
export function saveBookmark(apiBase: string, bookmark: string, now = Date.now()): boolean {
    if (!isWellFormedBookmark(bookmark) || !isConfigDirSafe()) return false;
    const target = bookmarkStorePath();
    const tmp = `${target}.${process.pid}${randomInt(1_000_000_000)}.tmp`; // random + "wx": no planted link is written through
    const lockPath = `${target}.lock`;
    let lock: number | null = null;
    try {
        const dir = getConfigDir();
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
        lock = acquireLock(lockPath);
        if (lock === null) {
            debug("D1 bookmark store is busy; not saving this one");
            return false;
        }
        // Only a bookmark still worth sending can win: one that stopped
        // being reused (too old) must not pin the store forever.
        const current = loadBookmark(apiBase, now);
        if (current && current !== bookmark && newerBookmark(current, bookmark) === current) {
            debug("A newer D1 bookmark is already saved; keeping it");
            return false;
        }
        const body: Stored = { api_base: apiBase, bookmark, saved_at: now };
        writeFileSync(tmp, JSON.stringify(body), { mode: 0o600, flag: "wx" });
        renameSync(tmp, target);
        return true;
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        debug(`Could not save the D1 bookmark: ${(err as Error).message}`);
        return false;
    } finally {
        if (lock !== null) {
            try { closeSync(lock); } catch { /* already closed */ }
            try { unlinkSync(lockPath); } catch { /* already gone */ }
        }
    }
}
