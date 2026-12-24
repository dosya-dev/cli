import { randomBytes } from "crypto";
import { existsSync, lstatSync, readdirSync, renameSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { basename, join, parse, resolve } from "path";

/**
 * Replacing and removing the program that runs, on Windows: while any copy of
 * it runs, its file can be renamed, and moved on its own drive, but not deleted
 * or replaced. So it is moved out of the way, and a later upgrade or uninstall
 * deletes it. A process that waits for that would be quicker, but security
 * programs take such a one for malware.
 */

/** What changes the disk here, in one place: the tests put the rules of Windows in front of it. */
export interface Disk {
    rename(from: string, to: string): void;
    remove(path: string): void;
    wait(ms: number): void;
    temp: string;
}

const realDisk = (): Disk => ({ rename: renameSync, remove: unlinkSync, wait: Bun.sleepSync, temp: resolve(tmpdir()) });

/** True when Windows did not let us at a file: something uses it, or the rights are missing. */
export function isRefused(err: unknown): boolean {
    return ["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "");
}

/** The same for the person who has to do something about it. */
export const REFUSED = "Another program is using it, or you do not have the rights to change files in that folder.";

/** Try again for three seconds: a virus scanner holds a file that is new to it for a moment. */
function patiently<T>(disk: Disk, attempt: () => T): T {
    for (const pause of [100, 200, 400, 800, 1600]) {
        try {
            return attempt();
        } catch (err) {
            if (!isRefused(err)) throw err;
            disk.wait(pause);
        }
    }
    return attempt();
}

/** Matches the names made of `before`, one of our own marks and `after`. Windows does not tell capitals apart. */
function named(before: string, mark: string, after: string): RegExp {
    const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    return new RegExp(`^${literal(before)}${mark}${literal(after)}$`, "iu");
}

/** The mark of a program that was moved out of the way: random, so that no name somebody chose looks like it. */
const OLD_MARK = "\\.old-[0-9a-f]{16}";

/** Rename the program within its folder. It keeps its ending, so that it can still be started. */
function moveAside(program: string, disk: Disk): string {
    const { dir, name, ext } = parse(program);
    const aside = join(dir, `${name}.old-${randomBytes(8).toString("hex")}${ext}`);
    disk.rename(program, aside);
    return aside;
}

/** Move a file to the temp folder, unless that is on another drive or closed to us. Returns where the file is then. */
function moveToTemp(file: string, disk: Disk): string {
    const there = join(disk.temp, basename(file));
    try {
        if (there !== file) disk.rename(file, there);
        return there;
    } catch {
        return file;
    }
}

/**
 * Where the program belongs: where it runs from, unless that is a file that
 * was moved aside. After a crash between the two renames in `replaceProgram`
 * it is the only one there, and gets its name back here.
 */
export function installedProgram(runsFrom: string, disk: Disk = realDisk()): string {
    const { dir, name, ext } = parse(runsFrom);
    const place = join(dir, name.replace(new RegExp(`${OLD_MARK}$`, "iu"), "") + ext);
    if (place !== runsFrom && !existsSync(place)) {
        try { disk.rename(runsFrom, place); } catch { /* an upgrade still puts the new one there */ }
    }
    return place;
}

/**
 * Put `newFile`, which lies in the same folder, in the place of the program.
 *
 * Between the two renames no program has the right name. They follow each
 * other at once, and whatever ends the process there leaves the whole old
 * program beside its place, where it can be started (see `installedProgram`).
 * When the second one fails, the first is taken back before we try again.
 */
export function replaceProgram(program: string, newFile: string, disk: Disk = realDisk()): void {
    const old = patiently(disk, () => {
        const aside = existsSync(program) ? moveAside(program, disk) : null;
        try {
            disk.rename(newFile, program);
        } catch (err) {
            // Unless another upgrade was quicker and has put its program there.
            if (aside && !existsSync(program)) putBack(aside, program, err as Error, disk);
            throw err;
        }
        return aside;
    });
    if (old) moveToTemp(old, disk);
}

function putBack(aside: string, program: string, reason: Error, disk: Disk): void {
    try {
        patiently(disk, () => disk.rename(aside, program));
    } catch {
        throw new Error(
            `the new version could not be put in place, and the old one could not be put back (${reason.message}). ` +
            `Your program is now ${aside}. Rename that file to ${basename(program)} to go on using it.`,
        );
    }
}

/**
 * Take the program out of its folder. Returns the files Windows did not let us
 * delete: in the temp folder, or where they were if they cannot be moved there.
 */
export function removeProgram(program: string, disk: Disk = realDisk()): string[] {
    if (existsSync(program)) patiently(disk, () => moveAside(program, disk));
    return removeLeftovers(program, { fresh: true }, disk).map(file => moveToTemp(file, disk));
}

/**
 * Delete what upgrades left behind: programs they moved out of the way, beside
 * this one or in the temp folder, and new ones that never got into place. Only
 * files with exactly the names we give. Returns those that could not go.
 *
 * A new one from the last hour can belong to an upgrade that is running at
 * this moment, so it stays unless `fresh` is set.
 */
export function removeLeftovers(program: string, opts: { fresh?: boolean } = {}, disk: Disk = realDisk()): string[] {
    const { dir, base, name, ext } = parse(program);
    const movedAside = named(name, OLD_MARK, ext);
    const neverInPlace = named(base, "\\.\\d+", ".tmp"); // see writeNewBinaryTemp
    const left: string[] = [];
    for (const folder of new Set([dir, disk.temp])) {
        let files: string[] = [];
        try { files = readdirSync(folder); } catch { /* it is not there, or not for us to read */ }
        for (const file of files) {
            const isNew = folder === dir && neverInPlace.test(file);
            if (!isNew && !movedAside.test(file)) continue;
            const path = join(folder, file);
            try {
                const st = lstatSync(path);
                if (!st.isFile() || (isNew && !opts.fresh && Date.now() - st.mtimeMs < 60 * 60 * 1000)) continue;
                disk.remove(path);
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") left.push(path);
            }
        }
    }
    return left;
}
