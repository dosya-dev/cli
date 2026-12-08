import { join } from "path";
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync } from "fs";
import { getConfigDir } from "./config";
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

/** The newer of two bookmarks; D1 orders them as strings. */
export function newerBookmark(a: string | null, b: string | null): string | null {
    if (!a) return b;
    if (!b) return a;
    return b.localeCompare(a) > 0 ? b : a;
}

export function loadBookmark(apiBase: string, now = Date.now()): string | null {
    try {
        const s = JSON.parse(readFileSync(bookmarkStorePath(), "utf8")) as Partial<Stored>;
        if (s.api_base !== apiBase) return null;
        if (typeof s.saved_at !== "number" || now - s.saved_at > BOOKMARK_MAX_AGE_MS || s.saved_at > now + 60_000) return null;
        return isWellFormedBookmark(s.bookmark) ? s.bookmark : null;
    } catch {
        return null;
    }
}

export function saveBookmark(apiBase: string, bookmark: string, now = Date.now()): void {
    if (!isWellFormedBookmark(bookmark)) return;
    const target = bookmarkStorePath();
    const tmp = `${target}.${process.pid}.tmp`;
    try {
        const dir = getConfigDir();
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
        const body: Stored = { api_base: apiBase, bookmark, saved_at: now };
        writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
        renameSync(tmp, target);
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        debug(`Could not save the D1 bookmark: ${(err as Error).message}`);
    }
}
