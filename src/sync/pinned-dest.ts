/**
 * Download destinations bound to the folder that was checked, not to a path
 * (bounty report 2026-12-20).
 *
 * Every download sink (sync download-new / download-update, the keep-both
 * conflict pull, `download --recursive`) checked that its destination was
 * inside the root, then waited on the network, then created a temp file and
 * renamed it into place by path. Another local account that could rename a
 * folder inside the root swapped the checked folder for a symlink during the
 * fetch, and the temp file and the rename went through the link: a file
 * outside the root was overwritten with remote content, and the no-clobber and
 * sensitive-name checks had only ever seen the path before the swap.
 *
 * A sink now pins its destination folder before the fetch: every folder from
 * the real root down to it is created or checked one component at a time
 * (never through a symlink), and the folder's device and inode are recorded.
 * The same walk runs again right before the temp file is created and right
 * before each rename, and the folder must still be that same device and inode
 * with a real path equal to the checked one. A folder that became a symlink,
 * moved, or was replaced fails that one file; nothing is written.
 *
 * The writes themselves use the pinned real path (the real root plus the
 * checked components), so the path that was checked is the path written.
 */
import { lstatSync, mkdirSync, realpathSync, renameSync, type BigIntStats } from "fs";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "path";
import { downloadToExclusiveTemp } from "./safe-path";

/** The destination folder is no longer the one the sink checked. */
export class DestinationChangedError extends Error {
    constructor(path: string, why: string) {
        super(`refused to write ${path}: ${why}. A folder in its path was moved or replaced during the download; nothing was written.`);
        this.name = "DestinationChangedError";
    }
}

export interface PinnedDestination {
    /** The root as given (for messages). */
    readonly root: string;
    /** realpath of the root when the pin was taken. */
    readonly rootReal: string;
    /** Components from the real root down to the destination folder. */
    readonly segments: readonly string[];
    /** The destination folder: rootReal joined with `segments`. */
    readonly dir: string;
    /** The final file path inside `dir`. */
    readonly target: string;
    readonly dev: bigint;
    readonly ino: bigint;
}

/**
 * Walk from the real root down `segments`, refusing any symlink or
 * non-directory, optionally creating missing folders (one component at a
 * time, never following a link). Returns the lstat of the last folder.
 */
function walk(rootReal: string, segments: readonly string[], create: boolean, label: string): BigIntStats {
    let cur = rootReal;
    let st: BigIntStats;
    try {
        st = lstatSync(cur, { bigint: true });
    } catch {
        throw new DestinationChangedError(label, "the root folder is gone");
    }
    if (!st.isDirectory()) throw new DestinationChangedError(label, "the root is not a folder");
    for (const seg of segments) {
        cur = join(cur, seg);
        let entry: BigIntStats | undefined;
        try {
            entry = lstatSync(cur, { bigint: true });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !create) {
                throw new DestinationChangedError(label, `cannot inspect "${seg}"`);
            }
            try {
                mkdirSync(cur);
            } catch (mkErr) {
                if ((mkErr as NodeJS.ErrnoException).code !== "EEXIST") throw mkErr;
            }
            try {
                entry = lstatSync(cur, { bigint: true });
            } catch {
                throw new DestinationChangedError(label, `cannot inspect "${seg}" after creating it`);
            }
        }
        if (entry.isSymbolicLink()) throw new DestinationChangedError(label, `"${seg}" is a symbolic link`);
        if (!entry.isDirectory()) throw new DestinationChangedError(label, `"${seg}" is not a folder`);
        st = entry;
    }
    // Belt and braces: the folder's real path must be the one that was walked.
    let real: string;
    try {
        real = realpathSync(cur);
    } catch {
        throw new DestinationChangedError(label, "the destination folder cannot be resolved");
    }
    if (real !== cur) throw new DestinationChangedError(label, "the destination folder resolves elsewhere");
    return st;
}

/**
 * Pin the folder `full` will be written into. `full` must already have passed
 * the lexical/symlink containment check (resolveRealWithinRoot). Missing
 * folders are created here, never through a symlink.
 */
export function pinDestination(root: string, full: string): PinnedDestination {
    let rootReal: string;
    try {
        rootReal = realpathSync(root);
    } catch {
        throw new DestinationChangedError(full, "the root folder cannot be resolved");
    }
    const rel = relative(resolve(root), dirname(resolve(full)));
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new DestinationChangedError(full, "the path is outside the root");
    }
    const segments = rel === "" ? [] : rel.split(sep);
    const st = walk(rootReal, segments, true, full);
    const dir = segments.length === 0 ? rootReal : join(rootReal, ...segments);
    return { root, rootReal, segments, dir, target: join(dir, basename(full)), dev: st.dev, ino: st.ino };
}

/** Throws DestinationChangedError unless the pinned folder is still in place. */
export function checkPinnedDestination(pin: PinnedDestination): void {
    let rootReal: string;
    try {
        rootReal = realpathSync(pin.root);
    } catch {
        throw new DestinationChangedError(pin.target, "the root folder cannot be resolved");
    }
    if (rootReal !== pin.rootReal) throw new DestinationChangedError(pin.target, "the root folder moved");
    const st = walk(pin.rootReal, pin.segments, false, pin.target);
    if (st.dev !== pin.dev || st.ino !== pin.ino) {
        throw new DestinationChangedError(pin.target, "the destination folder was replaced");
    }
}

/**
 * Re-check the pin, then stream `res` into a fresh exclusive temp file in the
 * pinned folder. Returns the temp path.
 */
export async function downloadIntoPinned(res: Response, pin: PinnedDestination, onChunk?: (bytes: number) => void): Promise<string> {
    checkPinnedDestination(pin);
    return downloadToExclusiveTemp(res, pin.target, onChunk);
}

/**
 * Re-check the pin and that `from` is still a regular file inside the pinned
 * folder, then rename it to `to` (default: the pinned target). Both paths
 * must be in the pinned folder.
 */
export function renameWithinPinned(pin: PinnedDestination, from: string, to: string = pin.target): void {
    if (dirname(from) !== pin.dir || dirname(to) !== pin.dir) {
        throw new DestinationChangedError(to, "the rename leaves the destination folder");
    }
    checkPinnedDestination(pin);
    let st;
    try {
        st = lstatSync(from);
    } catch {
        throw new DestinationChangedError(to, "the downloaded file is gone");
    }
    if (!st.isFile()) throw new DestinationChangedError(to, "the downloaded file is not a regular file");
    renameSync(from, to);
}

/**
 * Output folders pinned by PATH, for the two download doors that write their
 * output, temp, part and sidecar names as path strings instead of threading a
 * PinnedDestination along (a single file's download and `--zip`; the
 * recursive door threads its pin). The single-file and zip checks - server
 * name containment, the sensitive-name refusal, the overwrite prompt - all
 * judged the folder as it stood BEFORE the presigned-URL and content waits,
 * and nothing re-checked it at the sinks, so a folder swapped for a symbolic
 * link during the fetch took the temp file and both renames with it (bounty
 * report 2026-12-27).
 *
 * `pinOutputDir(outputPath)` records a pin for the folder the output lies in;
 * `assertOutputDirPinned(path)` rechecks the pin of `path`'s folder at every
 * sink and is a no-op for a folder nothing pinned, so the recursive door and
 * the sync engine read as before.
 */
const dirPins = new Map<string, PinnedDestination>();

export function pinOutputDir(outputPath: string): void {
    const full = resolve(outputPath);
    dirPins.set(dirname(full), pinDestination(dirname(full), full));
}

export function unpinOutputDir(outputPath: string): void {
    dirPins.delete(dirname(resolve(outputPath)));
}

/** Throws DestinationChangedError when `path` lies in a pinned folder that moved. */
export function assertOutputDirPinned(path: string): void {
    const pin = dirPins.get(dirname(resolve(path)));
    if (pin) checkPinnedDestination(pin);
}
