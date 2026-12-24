import { readdir, stat } from "fs/promises";
import { join, relative, sep } from "path";

export interface LocalEntry {
    size: number;
    mtimeMs: number;
    isDir: boolean;
}

export interface ScanResult {
    entries: Map<string, LocalEntry>;
    /** True if any directory could not be read - deletes are suppressed this cycle. */
    incomplete: boolean;
    /**
     * Root-relative paths that could not be read ("" is the root itself). A
     * run with any is not a complete sync and must say so: a backup of an
     * unreadable folder used to finish with exit 0 and nothing uploaded.
     */
    unreadable: string[];
    /**
     * Paths that exist but were not scanned, and why. "too-deep" (a
     * folder past MAX_DEPTH; nothing under it was seen) and "too-large" (a
     * file over MAX_FILE_SIZE) also set `incomplete`: files there are not
     * synced, and must never read as deleted. "not-regular" (a symlink,
     * socket, device...), "other-filesystem" (--one-file-system) and
     * "in-icloud" (macOS took it off the disk, see icloudStandInFor) are left
     * out on purpose and do not; the reconciler still never deletes the
     * server copy of a tracked file found at one of them.
     */
    skipped: SkippedPath[];
}

export interface SkippedPath {
    path: string;
    reason: "too-deep" | "too-large" | "not-regular" | "other-filesystem" | "in-icloud";
}

/**
 * The name a small ".photo.jpg.icloud" file stands for, or null. "Optimise Mac
 * Storage" on macOS 13 and older takes a file off the disk and leaves that in
 * its place. The file is in iCloud, not deleted, and the stand-in is not the
 * file. A document that is a folder (.pages) gets one as well.
 */
export function icloudStandInFor(name: string): string | null {
    return /^\.(.+)\.icloud$/is.exec(name)?.[1] ?? null;
}

/**
 * Whether `relPath` is, or lies under, a path the scan skipped. A tracked
 * file that is missing from the scan at such a path is not known to be gone.
 */
export function makeUnseenCheck(skipped: SkippedPath[]): (relPath: string) => boolean {
    if (skipped.length === 0) return () => false;
    const set = new Set(skipped.map(s => s.path));
    return (relPath: string) => {
        if (set.has(relPath)) return true;
        let i = relPath.indexOf("/");
        while (i !== -1) {
            if (set.has(relPath.slice(0, i))) return true;
            i = relPath.indexOf("/", i + 1);
        }
        return false;
    };
}

export interface ScanOptions {
    /**
     * Stay on the sync root's filesystem: skip any directory whose device id
     * differs from the root's. This excludes pseudo-filesystems (/proc, /sys,
     * /dev, /run - each a distinct mount whose files can block on read) and
     * other mounted disks / network shares. Essential for whole-disk backups.
     */
    oneFileSystem?: boolean;
}

export const MAX_DEPTH = 50;
export const MAX_FILE_SIZE = 100 * 1024 * 1024 * 1024; // 100 GB
const DIR_CONCURRENCY = 16;   // directories read in parallel per level

/**
 * Whether a root-relative path lies deeper than the scan goes. A folder at
 * depth MAX_DEPTH is the last one read, so a file inside it (MAX_DEPTH + 1
 * path segments) is the deepest the local side can see. A server file below
 * that would be downloaded once and then never seen by the scan again: the
 * two sides must agree on what is syncable, so the engine leaves such files
 * out of the plan instead (see runCycle).
 */
export function deeperThanScan(relPath: string): boolean {
    let segments = 1;
    for (let i = relPath.indexOf("/"); i !== -1; i = relPath.indexOf("/", i + 1)) segments++;
    return segments > MAX_DEPTH + 1;
}
const STAT_BATCH = 256;       // files statted in parallel per batch

/**
 * Walk a local directory into a `relPath -> entry` map (forward-slash paths,
 * root-relative). Excluded paths are skipped; symlinks/sockets/devices are
 * ignored. A directory that cannot be read sets `incomplete`, which the
 * reconciler uses to suppress deletions.
 *
 * Async and bounded-parallel so it scales to 100k+ files: directory reads and
 * file `stat`s run concurrently (throughput on high-latency/network mounts) and
 * every `await` yields the event loop, so a huge scan never freezes the process
 * (Ctrl-C stays responsive, progress can still render). The old synchronous
 * `readdirSync`/`statSync` walk blocked the loop for the whole traversal.
 */
export async function scanLocal(
    root: string,
    isExcluded: (relPath: string, isFolder: boolean) => boolean,
    opts: ScanOptions = {},
): Promise<ScanResult> {
    const entries = new Map<string, LocalEntry>();
    let incomplete = false;
    const unreadable: string[] = [];
    const skipped: SkippedPath[] = [];
    const relOf = (full: string) => relative(root, full).split(sep).join("/");

    // For --one-file-system, remember the root's device id so we can skip any
    // directory that lives on a different filesystem (a mount or pseudo-fs).
    let rootDev: number | null = null;
    if (opts.oneFileSystem) {
        try { rootDev = (await stat(root)).dev; } catch { /* fall back to no boundary */ }
    }

    // Phase 1 - discover the tree breadth-first, reading directories in bounded-
    // concurrency batches. Directories are recorded immediately; files are queued
    // for statting (readdir alone can't give a reliable size/mtime).
    const files: { full: string; rel: string }[] = [];
    let frontier: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];

    while (frontier.length > 0) {
        const nextFrontier: { dir: string; depth: number }[] = [];

        for (let i = 0; i < frontier.length; i += DIR_CONCURRENCY) {
            const batch = frontier.slice(i, i + DIR_CONCURRENCY);
            const listings = await Promise.all(batch.map(async ({ dir, depth }) => {
                if (depth > MAX_DEPTH) {
                    // Not read, so not known: a file moved down here would
                    // otherwise look deleted, and be deleted on the server.
                    incomplete = true;
                    skipped.push({ path: relOf(dir), reason: "too-deep" });
                    return null;
                }
                try {
                    return { entries: await readdir(dir, { withFileTypes: true }), dir, depth };
                } catch {
                    incomplete = true;
                    unreadable.push(relOf(dir));
                    return null;
                }
            }));

            for (const listing of listings) {
                if (!listing) continue;
                for (const item of listing.entries) {
                    const standsFor = item.isFile() ? icloudStandInFor(item.name) : null;
                    if (standsFor !== null) {
                        skipped.push({ path: relOf(join(listing.dir, standsFor)), reason: "in-icloud" });
                        continue;
                    }
                    const full = join(listing.dir, item.name);
                    const rel = relative(root, full).split(sep).join("/");
                    if (isExcluded(rel, item.isDirectory())) continue;

                    if (item.isDirectory()) {
                        // --one-file-system: don't cross into a mount / pseudo-fs.
                        // A boundary is intentional, so it does NOT set `incomplete`
                        // (that would needlessly suppress deletions this cycle).
                        if (rootDev !== null) {
                            let dev: number | null = null;
                            try { dev = (await stat(full)).dev; } catch { incomplete = true; unreadable.push(rel); continue; }
                            if (dev !== rootDev) { skipped.push({ path: rel, reason: "other-filesystem" }); continue; }
                        }
                        entries.set(rel, { size: 0, mtimeMs: 0, isDir: true });
                        nextFrontier.push({ dir: full, depth: listing.depth + 1 });
                    } else if (item.isFile()) {
                        files.push({ full, rel });
                    } else {
                        // Non-regular entries (symlinks, sockets, devices) are
                        // skipped on purpose, but remembered: see `skipped`.
                        skipped.push({ path: rel, reason: "not-regular" });
                    }
                }
            }
        }

        frontier = nextFrontier;
    }

    // Phase 2 - stat files in bounded-parallel batches. Awaiting each batch caps
    // both in-flight file handles and peak memory, and yields between batches.
    for (let i = 0; i < files.length; i += STAT_BATCH) {
        await Promise.all(files.slice(i, i + STAT_BATCH).map(async ({ full, rel }) => {
            try {
                const st = await stat(full);
                if (st.size > MAX_FILE_SIZE) {
                    incomplete = true;
                    skipped.push({ path: rel, reason: "too-large" });
                    return;
                }
                entries.set(rel, { size: st.size, mtimeMs: st.mtimeMs, isDir: false });
            } catch {
                incomplete = true;
                unreadable.push(rel);
            }
        }));
    }

    skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { entries, incomplete, unreadable: unreadable.sort(), skipped };
}
