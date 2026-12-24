/**
 * Path containment for the sync engine.
 *
 * Remote file/folder names arrive in the snapshot as untrusted, workspace-
 * controlled strings and are concatenated into a root-relative path (see
 * buildRemotePaths). A name containing "..", a path separator, an absolute or
 * drive/UNC prefix, or a control character can make join(root, relPath) escape
 * the configured sync root, letting a hostile snapshot write, overwrite, move,
 * or delete files anywhere on disk. Every local filesystem sink in the executor
 * must resolve its path through resolveWithinRoot and fail closed on null.
 *
 * The checks are platform-independent on purpose: the same snapshot bytes are
 * dangerous on Windows ("..\\") and on POSIX ("../"), and a client fails closed
 * regardless of which host it runs on. Both "/" and "\\" are treated as
 * separators so a "..\\" segment is caught even on a POSIX host, where
 * path.resolve would otherwise treat the backslash as an ordinary filename
 * character and miss it.
 */
import { lstatSync, realpathSync, openSync, writeSync, closeSync, rmSync } from "fs";
import { nameWithEnding } from "../file-name";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "path";
import { randomBytes } from "crypto";

/**
 * A root-relative path is safe only if every segment is an ordinary name:
 * no "." / ".." / empty segments, no absolute / drive-qualified / UNC prefix,
 * and no NUL or control characters.
 */
export function isSafeRelPath(relPath: string): boolean {
    if (typeof relPath !== "string" || relPath.length === 0) return false;
    if (/[\x00-\x1f]/.test(relPath)) return false;        // NUL / control chars
    // C:\ drive-qualified. "A: Contracts" is an ordinary name everywhere but on
    // Windows, where isSafeLocalRelPath refuses every colon.
    if (/^[a-zA-Z]:(?=[\\/]|$)/.test(relPath)) return false;
    if (/^[\\/]/.test(relPath)) return false;             // absolute / UNC / leading separator
    for (const seg of relPath.split(/[\\/]/)) {
        if (seg === "" || seg === "." || seg === "..") return false;
    }
    return true;
}

/** Windows device names. They are reserved with any extension too ("CON.txt"). */
// CONIN$ / CONOUT$ are the console input and output devices (ct_vfuR); COM0 /
// LPT0 are reserved too. Same list as the desktop sync rules (ignore-rules.ts).
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

/**
 * Why one remote-supplied name segment must not be written on Windows, or
 * null when it is an ordinary name.
 *
 * NTFS and the Win32 path layer give one directory several spellings, so a
 * name the exclude list has never heard of can still open an excluded folder
 * (the CVE-2019-1352 shape): `GIT~1` is the 8.3 short name of `.git`,
 * `.git::$INDEX_ALLOCATION` names its directory stream, and `.git.` or `.git `
 * lose the trailing dot or space on the way to disk. A download-new into a new
 * file under any of them passed the existence check and landed in
 * `.git\hooks`. Device names (`CON`, `NUL.txt`, ...) open a device instead of a
 * file. None of these can be a legitimate synced file on Windows, so refuse
 * them all rather than try to guess what each one aliases.
 */
export function unsafeWindowsSegment(seg: string): string | null {
    if (seg.includes(":")) return "contains ':' (an NTFS stream name)";
    if (/[. ]$/.test(seg)) return "ends with a dot or space, which Windows drops";
    if (/~\d/.test(seg)) return "has the shape of a Windows 8.3 short name";
    const stem = seg.split(".")[0].replace(/ +$/, "");
    if (WINDOWS_DEVICE_NAME.test(stem)) return "is a reserved Windows device name";
    return null;
}

/**
 * isSafeRelPath plus the host's own aliasing rules, for paths about to be
 * written, moved, or deleted locally.
 *
 * The Windows rules apply on win32 only. On POSIX a ':' or a trailing dot is an
 * ordinary character, the name cannot alias anything, and people do sync files
 * like "10:30 standup.txt" from macOS and Linux; refusing them there would
 * break those syncs to protect a filesystem that is not in play. The remote
 * snapshot keeps such files (buildRemotePaths only applies isSafeRelPath), so a
 * Windows client fails the individual action and carries the record forward
 * instead of mistaking the file for a remote delete.
 */
export function isSafeLocalRelPath(relPath: string, platform: NodeJS.Platform = process.platform): boolean {
    if (!isSafeRelPath(relPath)) return false;
    if (platform !== "win32") return true;
    return relPath.split(/[\\/]/).every(seg => unsafeWindowsSegment(seg) === null);
}

/**
 * A short reason a local sink refused `relPath`, for failure messages. Says
 * which segment is a Windows alias when that is the cause, so a user who sees
 * a refused `CON.txt` is not told it "escapes the sync root".
 */
export function unsafeLocalPathReason(relPath: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === "win32" && isSafeRelPath(relPath)) {
        for (const seg of relPath.split(/[\\/]/)) {
            const why = unsafeWindowsSegment(seg);
            if (why) return `${JSON.stringify(seg)} ${why}`;
        }
    }
    return "path escapes the target folder";
}

/**
 * Resolve `relPath` against `root`, returning the absolute path only if it
 * stays inside `root`; otherwise null. The prefix comparison appends the
 * separator so a sibling dir sharing the root's name (".../syncroot-evil") is
 * not mistaken for a child of ".../syncroot". Segments that alias something
 * else on this host (see isSafeLocalRelPath) are refused as well.
 */
export function resolveWithinRoot(root: string, relPath: string, platform: NodeJS.Platform = process.platform): string | null {
    if (!isSafeLocalRelPath(relPath, platform)) return null;
    const rootResolved = resolve(root);
    const full = resolve(rootResolved, relPath);
    if (full !== rootResolved && !full.startsWith(rootResolved + sep)) return null;
    return full;
}

/**
 * Symlink-aware containment for the filesystem sinks.
 *
 * resolveWithinRoot is purely lexical: it rejects "..", separators, and
 * absolute/UNC prefixes, but path.resolve does not follow symlinks, so a
 * *pre-existing directory symlink inside the root* (which the local scanner
 * deliberately skips, so it is never in the inventory) still yields a string
 * under the root and passes. A remote-controlled name like "alias/victim.txt",
 * where "alias" is such a symlink, would then be written through the symlink
 * and land outside the root. See the reconcile/executor download path.
 *
 * This gate runs the lexical check first, then walks from the candidate up to
 * the deepest component that exists on disk and resolves its real path. Because
 * realpath collapses every symlink in that ancestor, an escaping symlink
 * resolves outside the real root and fails closed. Segments below the deepest
 * existing ancestor cannot be symlinks (they do not exist yet) and were already
 * validated as ordinary names by isSafeRelPath, so appending them is safe.
 *
 * The sync model has no legitimate symlinks (the scanner skips them), so
 * refusing to write through any symlinked component never blocks a real sync.
 */
export function resolveRealWithinRoot(root: string, relPath: string, platform: NodeJS.Platform = process.platform): string | null {
    const full = resolveWithinRoot(root, relPath, platform);
    if (full === null) return null;

    let rootReal: string;
    try {
        rootReal = realpathSync(root);
    } catch {
        return null; // root must exist and be resolvable; fail closed otherwise
    }

    // Walk up to the deepest component that exists on disk. lstat does not
    // follow the final component, so a dangling symlink still counts as
    // existing and is caught here rather than slipping through as "not yet
    // created".
    let probe = full;
    for (;;) {
        let symlink = false;
        let exists = true;
        try {
            symlink = lstatSync(probe).isSymbolicLink();
        } catch {
            exists = false; // this component does not exist yet - keep walking up
        }
        if (exists) {
            // The sync model has no legitimate symlinks, so refuse to write
            // through or onto any symlinked component, escaping or not.
            if (symlink) return null;
            let real: string;
            try {
                real = realpathSync(probe);
            } catch {
                return null;
            }
            // realpath also collapses any symlink in probe's ancestors, so an
            // escaping directory symlink above this point resolves outside the
            // real root and is caught by the containment check.
            if (real !== rootReal && !real.startsWith(rootReal + sep)) return null;
            return full;
        }
        const parent = dirname(probe);
        if (parent === probe) return null; // reached the filesystem root without an existing ancestor
        probe = parent;
    }
}

/** realpath that reports the on-disk spelling (case, 8.3 names expanded on Windows). */
const realpathNative: (p: string) => string = realpathSync.native ?? realpathSync;

/**
 * The root-relative path (with "/" separators) that `relPath` really lands
 * on, read from disk rather than from the string: the deepest existing
 * ancestor is resolved with the native realpath, which returns the name the
 * filesystem stored. `.GIT`, `GIT~1`, a decomposed or compatibility-folded
 * spelling of `.git` all come back as `.git`. Components below that ancestor
 * do not exist yet and are appended as given. Null when the root cannot be
 * resolved or the result is outside it; callers fail closed on null.
 */
export function realRelPath(root: string, relPath: string): string | null {
    let rootReal: string;
    try {
        rootReal = realpathNative(root);
    } catch {
        return null;
    }
    const tail: string[] = [];
    let probe = resolve(root, relPath);
    for (;;) {
        let real: string | null = null;
        try {
            real = realpathNative(probe);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR") return null;
        }
        if (real !== null) {
            const rel = relative(rootReal, real);
            if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
            const head = rel === "" ? [] : rel.split(sep);
            return [...head, ...tail.reverse()].join("/");
        }
        const parent = dirname(probe);
        if (parent === probe) return null;
        tail.push(basename(probe));
        probe = parent;
    }
}

/**
 * True when `relPath`, resolved against what is on disk, falls under an
 * excluded or protected path (see realRelPath). This is the check that does
 * not depend on predicting every alias a filesystem accepts: whatever spelling
 * the remote used, the existing directory it would write into has one real
 * name, and that name is matched against the excludes. Fails closed (true)
 * when the real path cannot be worked out.
 */
export function landsInExcluded(root: string, relPath: string, isExcluded: (relPath: string) => boolean): boolean {
    const real = realRelPath(root, relPath);
    if (real === null) return true;
    return real !== "" && isExcluded(real);
}

/**
 * Create a fresh temp file next to `finalPath` for a download to stream into,
 * returning its fd and path. The file is opened with "wx" (O_CREAT|O_EXCL), so
 * an existing file or symlink at the temp name is never truncated or written
 * through; on a collision a random infix is tried instead. The name always
 * ends in `.dosya-partial`, which the sync scanner ignores.
 */
export function openExclusiveTemp(finalPath: string): { fd: number; path: string } {
    const candidates = [nameWithEnding(finalPath, ".dosya-partial")];
    for (let i = 0; i < 8; i++) candidates.push(nameWithEnding(finalPath, `.${randomBytes(6).toString("hex")}.dosya-partial`));
    let lastErr: unknown;
    for (const path of candidates) {
        try {
            return { fd: openSync(path, "wx", 0o600), path };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            lastErr = err;
        }
    }
    throw lastErr;
}

/**
 * Stream a fetch response into a fresh exclusive temp file next to
 * `finalPath` (see openExclusiveTemp) and return the temp path for the caller
 * to rename into place. On failure the temp file is removed before the error
 * is rethrown.
 */
export async function downloadToExclusiveTemp(res: Response, finalPath: string, onChunk?: (bytes: number) => void): Promise<string> {
    const { fd, path } = openExclusiveTemp(finalPath);
    try {
        if (res.body) {
            const reader = res.body.getReader();
            let offset = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                writeSync(fd, value, 0, value.byteLength, offset);
                offset += value.byteLength;
                onChunk?.(value.byteLength);
            }
        }
        closeSync(fd);
        return path;
    } catch (err) {
        try { closeSync(fd); } catch { /* already closed */ }
        try { rmSync(path, { force: true }); } catch { /* best effort */ }
        throw err;
    }
}
