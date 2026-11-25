import { join } from "path";
import { mkdirSync, existsSync, writeFileSync, renameSync, unlinkSync, readFileSync } from "fs";
import { getConfigDir } from "../config";
import type { SyncConfig, SyncPair } from "./types";

/** Names never synced, regardless of a pair's user excludes. */
export const DEFAULT_IGNORES = [
    ".git",
    ".DS_Store",
    "Thumbs.db",
    ".dosyaignore",
    "*.dosya-upload",
    "*.dosya-download",
    "*.dosya-partial",
];

/**
 * Read a `.dosyaignore` file at the sync root, if present. One glob per line;
 * blank lines and `#` comments are skipped. Merged with a pair's `excludes`.
 */
export function loadDosyaIgnore(root: string): string[] {
    try {
        return readFileSync(join(root, ".dosyaignore"), "utf8")
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l.length > 0 && !l.startsWith("#"));
    } catch {
        return [];
    }
}

export function syncDir(): string {
    return join(getConfigDir(), "sync");
}

export function syncConfigPath(): string {
    return join(syncDir(), "config.json");
}

export function syncStateDir(): string {
    return join(syncDir(), "state");
}

/** Stable id for a pair, derived from its local+remote so it never depends on a clock. */
export function pairId(local: string, remote: string): string {
    const h = new Bun.CryptoHasher("sha256");
    h.update(`${local}\0${remote}`);
    return h.digest("hex").slice(0, 12);
}

export function loadSyncConfig(): SyncConfig {
    try {
        const text = readFileSync(syncConfigPath(), "utf8");
        const parsed = JSON.parse(text) as SyncConfig;
        return { pairs: parsed.pairs ?? [] };
    } catch {
        return { pairs: [] };
    }
}

export function saveSyncConfig(config: SyncConfig): void {
    const dir = syncDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${syncConfigPath()}.${process.pid}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
        renameSync(tmp, syncConfigPath());
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        throw err;
    }
}

/**
 * Whether this platform's default filesystems fold case. On Windows and macOS
 * `.GIT` and `.git` are the same directory, so an exclude has to match both or
 * a remote path that differs only by case walks straight into an ignored one
 * (bounty 2026-11-07: a remote `.GIT/hooks/pre-commit` landed in the local
 * `.git`, and a rename to `.DOSYAIGNORE` replaced the real `.dosyaignore`).
 */
export const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

/**
 * Bring a path or a glob to one spelling the filesystem would treat it as,
 * so an exclude cannot be dodged by writing the same name differently.
 *
 * - NFC always. APFS stores names as given but looks them up regardless of
 *   normalization, so an excluded `caf\u00E9` is also reachable as `cafe` plus
 *   a combining accent. On filesystems that keep NFC and NFD apart this only
 *   makes an exclude catch both spellings, which errs on the side of not
 *   syncing.
 * - Full Unicode case folding when the filesystem folds case. A plain ASCII
 *   `i` flag misses `.do\u017Fyaignore` (LONG S folds to `s`) and the KELVIN
 *   SIGN (folds to `k`); upper-then-lower casing catches those and the
 *   multi-letter folds (`\u00DF` and `SS`) the regex flag cannot.
 */
export function foldForMatch(text: string, caseInsensitive: boolean): string {
    const nfc = text.normalize("NFC");
    return caseInsensitive ? nfc.toUpperCase().toLowerCase().normalize("NFC") : nfc;
}

/**
 * On Windows, drop a `:stream` suffix and trailing dots and spaces from every
 * segment of a path, as the Win32 path layer does before the name reaches
 * NTFS, so `.git::$INDEX_ALLOCATION` and `.git.` are matched as `.git`. The
 * executor refuses such names outright (see safe-path.ts); this keeps the
 * planner from treating them as something other than the name they open.
 * Paths only: applied to a glob it would turn `*.` into `*`.
 */
export function stripWin32AliasSuffixes(relPath: string): string {
    return relPath.split("/").map(seg => {
        const trimmed = seg.replace(/:.*$/s, "").replace(/[. ]+$/, "");
        return trimmed === "" ? seg : trimmed;
    }).join("/");
}

/** Translate one (already folded) glob (`*`, `**`, `?`) to an anchored RegExp. */
function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            if (glob[i + 1] === "*") { re += ".*"; i++; }
            else re += "[^/]*";
        } else if (c === "?") {
            re += "[^/]";
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`, caseInsensitive ? "iu" : "u");
}

/**
 * Build an "is excluded" predicate. A path is excluded when the whole
 * root-relative path matches a glob, or any single segment does (so
 * `node_modules` catches `node_modules/x/y`).
 */
export function compileExcludes(
    globs: string[],
    caseInsensitive: boolean = CASE_INSENSITIVE_FS,
    platform: NodeJS.Platform = process.platform,
): (relPath: string) => boolean {
    const regexes = globs.filter(Boolean).map(g => globToRegExp(foldForMatch(g, caseInsensitive), caseInsensitive));
    if (regexes.length === 0) return () => false;
    return (rawPath: string): boolean => {
        const folded = foldForMatch(rawPath, caseInsensitive);
        const relPath = platform === "win32" ? stripWin32AliasSuffixes(folded) : folded;
        const segments = relPath.split("/");
        return regexes.some(re => re.test(relPath) || segments.some(seg => re.test(seg)));
    };
}

/**
 * The full exclude predicate for a pair: built-in ignores, the pair's own
 * excludes, and the root's `.dosyaignore`. The planner and the executor's
 * last-moment checks must agree on this, so both build it here.
 */
export function pairExcludes(pair: Pick<SyncPair, "local" | "excludes">): (relPath: string) => boolean {
    return compileExcludes([...DEFAULT_IGNORES, ...pair.excludes, ...loadDosyaIgnore(pair.local)]);
}
