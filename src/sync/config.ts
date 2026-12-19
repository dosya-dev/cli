import { randomInt } from "crypto";
import { join } from "path";
import { mkdirSync, existsSync, writeFileSync, renameSync, unlinkSync, readFileSync, readdirSync, lstatSync, rmSync } from "fs";
import { randomBytes } from "crypto";
import { getConfigDir } from "../config";
import type { SyncConfig, SyncPair } from "./types";
import { foldName } from "./sensitive-path";

/** Names never synced, regardless of a pair's user excludes. */
export const DEFAULT_IGNORES = [
    ".git",
    ".DS_Store",
    "Thumbs.db",
    ".dosyaignore",
    "*.dosya-upload",
    "*.dosya-upload.*.tmp",
    "*.dosya-download",
    "*.dosya-download.*.tmp",
    "*.dosya-partial",
    "*.dosya-part",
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
    const tmp = `${syncConfigPath()}.${process.pid}${randomInt(1_000_000_000)}.tmp`; // random + "wx": no planted link is written through
    try {
        writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
        renameSync(tmp, syncConfigPath());
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        throw err;
    }
}

/**
 * Turn a pair's allow-sensitive setting on or off, in place. Returns the pair,
 * or null when no pair has that id. Off removes the key rather than storing
 * `false`, so a pair that never opted in and one that opted out read the same.
 * See ./sensitive-sync.ts.
 */
export function setPairAllowSensitive(config: SyncConfig, id: string, allow: boolean): SyncPair | null {
    const pair = config.pairs.find(p => p.id === id);
    if (!pair) return null;
    if (allow) pair.allowSensitive = true;
    else delete pair.allowSensitive;
    return pair;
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
 * - Full Unicode case folding when the filesystem folds case, through the
 *   same foldName the sensitive-path check uses, so the two can never
 *   disagree on which names are one. A plain ASCII `i` flag misses
 *   `.do\u017Fyaignore` (LONG S folds to `s`) and the KELVIN SIGN (folds to
 *   `k`), and upper-then-lower alone turned CAPITAL SHARP S (U+1E9E) into
 *   `\u00DF` instead of `ss`, so `ma\u1E9E.txt` and `mass.txt`, one file on
 *   APFS, were not seen as a clash.
 */
export function foldForMatch(text: string, caseInsensitive: boolean): string {
    return caseInsensitive ? foldName(text) : text.normalize("NFC");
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

/** Swap the case of every letter in a name ("aB" -> "Ab"); null when it has none. */
function swapCase(name: string): string | null {
    let out = "";
    for (const ch of name) {
        const up = ch.toUpperCase();
        out += up === ch ? ch.toLowerCase() : up;
    }
    return out === name ? null : out;
}

/** Per sync root: whether the filesystem holding it folds case. */
const probedCaseInsensitive = new Map<string, boolean>();

/**
 * Whether the filesystem that holds `root` folds case, asked of that
 * filesystem rather than inferred from the OS (Strix pentest 2026-12-01,
 * F19): an exFAT/FAT32 stick, ntfs-3g, CIFS or 9p mount on Linux folds case
 * while `process.platform` says it does not, and a case-sensitive matcher
 * there let a remote `.GIT/hooks/pre-commit` land in the real `.git`.
 *
 * Reads first: an existing entry whose case-swapped spelling is not itself
 * listed but still resolves means the lookup folded. An empty root gets a
 * throwaway probe file. Cached per root; falls back to the platform default
 * only when neither probe is possible.
 */
export function probeCaseInsensitive(root: string, fallback: boolean = CASE_INSENSITIVE_FS): boolean {
    const cached = probedCaseInsensitive.get(root);
    if (cached !== undefined) return cached;
    let answer: boolean | null = null;
    try {
        const names = readdirSync(root);
        const listed = new Set(names);
        for (const name of names) {
            const swapped = swapCase(name);
            if (swapped === null || listed.has(swapped)) continue;
            try {
                lstatSync(join(root, swapped));
                answer = true;
            } catch {
                answer = false;
            }
            break;
        }
        if (answer === null) {
            const probe = `.dosya-case-probe-${randomBytes(4).toString("hex")}-a`;
            const probePath = join(root, probe);
            try {
                writeFileSync(probePath, "", { flag: "wx", mode: 0o600 });
                try {
                    lstatSync(join(root, probe.toUpperCase()));
                    answer = true;
                } catch {
                    answer = false;
                }
            } finally {
                try { rmSync(probePath, { force: true }); } catch { /* best effort */ }
            }
        }
    } catch {
        answer = null;
    }
    const result = answer ?? fallback;
    probedCaseInsensitive.set(root, result);
    return result;
}

/** Forget cached probes (tests). */
export function resetCaseProbeCache(): void {
    probedCaseInsensitive.clear();
}

/**
 * The names the engine guarantees never to touch, matched the same way on
 * every host and every filesystem: NFC, full Unicode case folding, a Win32
 * `:stream` suffix and trailing dots/spaces dropped (FAT and NTFS drop them
 * wherever they are mounted), and the 8.3 short-name shape of each (`GIT~1`,
 * `DOSYAI~1`). Over-matching only means a remote name like `.GIT` is not
 * synced, which is the safe side for a protected name (F19).
 */
const protectedMatcher = compileExcludes(DEFAULT_IGNORES, true, "win32");

/** The 8.3 stem a FAT/NTFS volume would give a long name: up to 6 letters of the name without dots or spaces. */
function shortNameStem(name: string): string {
    return name.replace(/[. ]/g, "").slice(0, 6).toLowerCase();
}

const PROTECTED_SHORT_STEMS = DEFAULT_IGNORES
    .filter(g => !g.includes("*") && !g.includes("?"))
    .map(shortNameStem)
    .filter(stem => stem.length > 0);

/** Whether one path segment is an 8.3 short-name alias of a protected name. */
function isProtectedShortName(seg: string): boolean {
    const m = /^([^~]{1,6})~\d+(\.[^.]{0,3})?$/.exec(seg.normalize("NFC").toLowerCase().replace(/[. ]+$/, ""));
    return m !== null && PROTECTED_SHORT_STEMS.some(stem => stem.startsWith(m[1]) || m[1] === stem);
}

/** True when any segment of `relPath` is (an alias of) a protected name. */
export function isProtectedPath(relPath: string): boolean {
    if (protectedMatcher(relPath)) return true;
    return relPath.split("/").some(isProtectedShortName);
}

/**
 * The full exclude predicate for a pair: built-in ignores, the pair's own
 * excludes, and the root's `.dosyaignore`. The planner and the executor's
 * last-moment checks must agree on this, so both build it here.
 *
 * The built-in names go through isProtectedPath (case-, Unicode- and
 * alias-insensitive everywhere). The user's excludes fold case when the
 * filesystem holding the root does (probeCaseInsensitive, not the OS), and
 * then also ignore Win32 alias suffixes, since such a volume may be FAT.
 */
export function pairExcludes(pair: Pick<SyncPair, "local" | "excludes">): (relPath: string) => boolean {
    const caseInsensitive = CASE_INSENSITIVE_FS || probeCaseInsensitive(pair.local);
    const user = compileExcludes(
        [...pair.excludes, ...loadDosyaIgnore(pair.local)],
        caseInsensitive,
        caseInsensitive ? "win32" : process.platform,
    );
    return (relPath: string): boolean => isProtectedPath(relPath) || user(relPath);
}
