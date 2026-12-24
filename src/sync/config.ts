import { randomInt } from "crypto";
import { join } from "path";
import { mkdirSync, existsSync, writeFileSync, renameSync, unlinkSync, readFileSync, readdirSync, lstatSync, statSync, rmSync, accessSync, constants } from "fs";
import { randomBytes } from "crypto";
import { getConfigDir, assertSafeConfigDir, configDirWithin, mayReadConfigDir } from "../config";
import { fatal, EXIT } from "../output";
import type { ConflictStrategy, SyncConfig, SyncMode, SyncPair } from "./types";
import { readText } from "../text-file";
import { foldName } from "./sensitive-path";

/** Names never synced, regardless of a pair's user excludes. */
export const DEFAULT_IGNORES = [
    ".git",
    ".DS_Store",
    "Thumbs.db",
    ".dosyaignore",
    // The CLI's own folder: an API key in plain text, and records that every
    // run writes again. With XDG_CONFIG_HOME it is elsewhere, see pairExcludes.
    ".dosya",
    "*.dosya-upload",
    "*.dosya-upload.*.tmp",
    "*.dosya-download",
    "*.dosya-download.*.tmp",
    "*.dosya-partial",
    "*.dosya-part",
];

/**
 * Whether this user is kept out of the folder itself. Any other error (a
 * network drive that stutters) is no answer: a moment later it may be open.
 */
function isClosedFolder(path: string): boolean {
    try {
        accessSync(path, constants.R_OK | constants.X_OK);
        readdirSync(path); // Windows, and macOS for a private folder, only refuse this
        return false;
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === "EACCES" || code === "EPERM";
    }
}

/**
 * Read a `.dosyaignore` file at the sync root, if present. One glob per line;
 * blank lines and `#` comments are skipped. Merged with a pair's `excludes`.
 *
 * Throws when it is there but cannot be read: taken for an empty one, the
 * files it is to keep off dosya were uploaded.
 */
export function loadDosyaIgnore(root: string): string[] {
    const path = join(root, ".dosyaignore");
    let text: string;
    try {
        text = readText(path);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // A link whose target is missing (a drive that is not connected) is an
        // ignore file that cannot be read, not a missing one. In a folder that
        // is closed itself nothing can be read, so nothing of it is sent
        // either: the scan and the root check say what is wrong.
        const isMissing = code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false });
        if (isMissing || code === "ENOTDIR" || isClosedFolder(root)) return [];
        throw new Error(
            `the ignore file ${path} cannot be read (${(err as Error).message}), so it is not known which files to leave out. ` +
            "Make it readable, or remove it, and run again.",
        );
    }
    return text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith("#"));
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

export const MODES: readonly SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];
export const CONFLICTS: readonly ConflictStrategy[] = ["last-write-wins", "keep-both"];

/** What is wrong with how a listed pair is to be synced, or null. Any word the engine does not know would be synced both ways. */
function settingProblem(p: SyncPair): string | null {
    if (!MODES.includes(p.syncMode)) return `the mode ${JSON.stringify(p.syncMode) ?? "(none)"}. It is one of: ${MODES.join(", ")}`;
    if (!CONFLICTS.includes(p.conflictStrategy)) return `the conflict setting ${JSON.stringify(p.conflictStrategy) ?? "(none)"}. It is one of: ${CONFLICTS.join(", ")}`;
    return null;
}

/** The one shape pairId() has ever made. */
const PAIR_ID = /^[0-9a-f]{12}$/;

/**
 * The stored pairs. No file, or an empty one, means none.
 *
 * Exits, and changes nothing, when the file cannot be read or parsed: taken
 * for an empty one, the next `sync add` would write over every pair in it.
 * The same for a pair whose id is not one of ours. The id names files (see
 * ./state.ts), so an id like "../../x" would let the config choose which
 * file a reset deletes; and dropping that pair here would delete it from the
 * file on the next save.
 */
export function loadSyncConfig(): SyncConfig {
    if (!mayReadConfigDir(getConfigDir())) return { pairs: [] };
    const path = syncConfigPath();
    let pairs: SyncPair[] = [];
    try {
        const text = readText(path);
        if (text.trim() !== "") pairs = (JSON.parse(text) as SyncConfig).pairs ?? [];
        if (!Array.isArray(pairs)) throw new Error("it holds no list of pairs");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return { pairs: [] };
        fatal(
            `Cannot read your sync pairs from ${path}: ${(err as Error).message}. ` +
            "Nothing was synced or changed. Repair the file, or move it away to start without pairs.",
            EXIT.USAGE,
        );
    }
    for (const p of pairs) {
        if (typeof p?.id === "string" && PAIR_ID.test(p.id)) {
            const problem = settingProblem(p);
            if (problem) fatal(`Sync pair ${p.id} in ${path} has ${problem}. Nothing was synced or changed. Correct it in the file.`, EXIT.USAGE);
            continue;
        }
        fatal(
            `A sync pair in ${path} has the id ${JSON.stringify(p?.id) ?? "(none)"}, which dosya did not make: ` +
            "pair ids are 12 characters, 0-9 and a-f, and name files on this computer. " +
            "Nothing was synced or changed. Remove that pair from the file and add it again with: dosya sync add",
            EXIT.USAGE,
        );
    }
    return { pairs };
}

/**
 * The pair as the list has it now, or null when it is no longer in it.
 *
 * A watch runs for days and asks this before every cycle: a pair that was
 * removed, or removed and added again with another mode, must not go on with
 * what it was at the start. A list that cannot be read, or holds something
 * unexpected, says nothing: the pair then goes on as it was.
 */
export function pairAsListed(pair: SyncPair): SyncPair | null {
    let pairs: unknown;
    try {
        const text = readText(syncConfigPath());
        pairs = text.trim() === "" ? [] : (JSON.parse(text) as SyncConfig | null)?.pairs ?? [];
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : pair;
    }
    if (!Array.isArray(pairs)) return pair;
    const now = (pairs as SyncPair[]).find(p => p?.id === pair.id);
    if (!now) return null;
    return settingProblem(now) ? pair : now;
}

/** The pairs for somebody who only wants to mention one: none when the list cannot be used. */
export function pairsForAdvice(): SyncPair[] {
    try {
        const { pairs } = JSON.parse(readText(syncConfigPath())) as SyncConfig;
        return pairs.filter(p => typeof p.id === "string" && typeof p.local === "string" && Array.isArray(p.excludes));
    } catch {
        return [];
    }
}

/**
 * Whether two states of a pair ask for the same work. A setting that only
 * lets more through (allow-sensitive) can wait for the next run; a run with
 * another mode, folder or exclude list must not go on.
 */
export function asksForTheSame(a: SyncPair, b: SyncPair): boolean {
    const what = (p: SyncPair) => JSON.stringify([p.local, p.remoteWorkspaceId, p.remoteFolderId, p.syncMode, p.conflictStrategy, p.excludes, p.oneFileSystem === true]);
    return what(a) === what(b);
}

export function saveSyncConfig(config: SyncConfig): void {
    assertSafeConfigDir(getConfigDir());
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
 * One spelling for the names a disk stores as one, to find those it cannot
 * keep apart. As foldForMatch, but for the Turkish dotless \u0131: that one
 * reads it as an `i`, which is right for what must not slip through a rule,
 * while every disk keeps `s\u0131n\u0131r.txt` next to `sinir.txt`, and
 * neither of them was synced.
 */
export function diskKey(text: string, caseInsensitive: boolean): string {
    return text.normalize("NFC").split("\u0131").map(part => foldForMatch(part, caseInsensitive)).join("\u0131");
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

/** Translate one (already folded) glob (`*`, `**`, `?`) to the source of a RegExp. */
function globSource(glob: string): string {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            // "**/" is any number of folders, none included.
            if (glob.startsWith("**/", i) && (i === 0 || glob[i - 1] === "/")) { re += "(?:.*/)?"; i += 2; }
            else if (glob[i + 1] === "*") { re += ".*"; i++; }
            else re += "[^/]*";
        } else if (c === "?") {
            re += "[^/]";
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return re;
}

/** One pattern, for a list that has exceptions in it. `name` is matched with the last part of a path, `path` with all of it. */
interface Rule {
    name?: RegExp;
    path?: RegExp;
    foldersOnly: boolean;
    except: boolean;
}

/**
 * The slow way, for a list with exceptions: the last pattern that matches
 * decides, for each folder above the path and then for the path itself.
 * Nothing comes back from inside an ignored folder, as in a .gitignore: the
 * scan does not even open it.
 */
function byLastMatch(rules: Rule[]): (relPath: string, isFolder: boolean) => boolean {
    const decide = (relPath: string, isFolder: boolean): boolean => {
        const name = relPath.slice(relPath.lastIndexOf("/") + 1);
        let hit = false;
        for (const rule of rules) {
            if (rule.foldersOnly && !isFolder) continue;
            if (rule.name?.test(name) || rule.path?.test(relPath)) hit = !rule.except;
        }
        return hit;
    };
    const folders = new Map<string, boolean>();
    const inIgnoredFolder = (relPath: string): boolean => {
        const slash = relPath.lastIndexOf("/");
        if (slash === -1) return false;
        const folder = relPath.slice(0, slash);
        let hit = folders.get(folder);
        if (hit === undefined) {
            hit = inIgnoredFolder(folder) || decide(folder, true);
            folders.set(folder, hit);
        }
        return hit;
    };
    return (relPath, isFolder) => inIgnoredFolder(relPath) || decide(relPath, isFolder);
}

/**
 * Build an "is excluded" predicate. A glob with a slash in it is a path from
 * the root (`projects/archive`, `build/*`), one without is a name at any depth
 * (`node_modules`, `*.log`). Both cover everything below what they match. The
 * local scan stops at an excluded folder by itself, but the server lists files
 * only: one that was not covered there read as deleted here, and was deleted
 * on the server.
 *
 * A slash at the end (`build/`) means folders only, so whoever asks about a
 * folder itself says so. A slash in front (`/build`) means the root only.
 * `!` in front makes an exception from the patterns before it.
 */
export function compileExcludes(
    globs: string[],
    caseInsensitive: boolean = CASE_INSENSITIVE_FS,
    platform: NodeJS.Platform = process.platform,
): (relPath: string, isFolder?: boolean) => boolean {
    const paths: RegExp[] = [];
    const names: RegExp[] = [];
    const folderNames: RegExp[] = [];
    const rules: Rule[] = [];
    const flags = caseInsensitive ? "isu" : "su"; // "s": a name may hold a line break
    for (const written of globs) {
        const except = written.startsWith("!");
        // `\!name` is a name that starts with an exclamation mark.
        const glob = except ? written.slice(1) : written.replace(/^\\!/, "!");
        const fromRoot = /^\.?\//.test(glob);
        const trimmed = glob.replace(/\/+$/, "");
        const body = trimmed.replace(/^\.?\//, "");
        if (body === "") continue;
        const foldersOnly = trimmed !== glob;
        const isPath = fromRoot || body.includes("/");
        const source = globSource(foldForMatch(body, caseInsensitive));
        const exact = new RegExp(`^(?:${source})$`, flags);
        rules.push({ foldersOnly, except, ...(isPath ? {} : { name: exact }), ...(isPath || body.includes("**") ? { path: exact } : {}) });
        if (!isPath) (foldersOnly ? folderNames : names).push(exact);
        // The path itself or a folder above it. (`**` also crosses folders in a glob without a slash.)
        if (isPath || body.includes("**")) paths.push(new RegExp(`^(?:${source})${foldersOnly ? "/" : "(?:/|$)"}`, flags));
    }
    if (rules.length === 0) return () => false;
    const ordered = rules.some(rule => rule.except) ? byLastMatch(rules) : undefined;
    return (rawPath: string, isFolder = false): boolean => {
        const folded = foldForMatch(rawPath, caseInsensitive);
        const named = platform === "win32" ? stripWin32AliasSuffixes(folded) : folded;
        if (ordered) return ordered(named, isFolder);
        const relPath = isFolder ? `${named}/` : named;
        const segments = relPath.split("/");
        return names.some(re => segments.some(seg => re.test(seg)))
            || paths.some(re => re.test(relPath))
            || folderNames.some(re => segments.some((seg, i) => i < segments.length - 1 && re.test(seg)));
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

/** Per sync root: whether the filesystem holding it folds case, and which one that was. */
const probedCaseInsensitive = new Map<string, { dev: number | null; answer: boolean }>();

/**
 * Whether the filesystem that holds `root` folds case, asked of that
 * filesystem rather than inferred from the OS (Strix pentest 2026-12-01,
 * F19): an exFAT/FAT32 stick, ntfs-3g, CIFS or 9p mount on Linux folds case
 * while `process.platform` says it does not, and a case-sensitive matcher
 * there let a remote `.GIT/hooks/pre-commit` land in the real `.git`.
 *
 * Reads first: an existing entry whose case-swapped spelling is not itself
 * listed but still resolves means the lookup folded. An empty root gets a
 * throwaway probe file. Kept per root for as long as the same disk is there: a
 * watch runs for days, and may have started before that one was mounted.
 * Falls back to the platform default only when neither probe is possible.
 */
export function probeCaseInsensitive(root: string, fallback: boolean = CASE_INSENSITIVE_FS): boolean {
    const dev = statSync(root, { throwIfNoEntry: false })?.dev ?? null;
    const cached = probedCaseInsensitive.get(root);
    if (cached?.dev === dev) return cached.answer;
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
    probedCaseInsensitive.set(root, { dev, answer: result });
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
 *
 * Of the user's patterns the later one decides where there are exceptions, and
 * `--exclude` comes after the file. The built-in names have no exceptions.
 *
 * On Windows a person writes `projects\archive`, so there a backslash is a
 * slash. Everywhere else it can be part of a name.
 */
export function pairExcludes(
    pair: Pick<SyncPair, "local" | "excludes">,
    platform: NodeJS.Platform = process.platform,
): (relPath: string, isFolder?: boolean) => boolean {
    const caseInsensitive = CASE_INSENSITIVE_FS || probeCaseInsensitive(pair.local);
    const written = [...loadDosyaIgnore(pair.local), ...pair.excludes];
    const user = compileExcludes(
        platform === "win32" ? written.map(glob => glob.replaceAll("\\", "/")) : written,
        caseInsensitive,
        caseInsensitive ? "win32" : platform,
    );
    const own = ownFolder(pair.local);
    return (relPath: string, isFolder?: boolean): boolean => isProtectedPath(relPath) || own(relPath) || user(relPath, isFolder);
}

/** Whether a path in `root` is the CLI's own config folder, or lies in it. */
function ownFolder(root: string): (relPath: string) => boolean {
    const at = configDirWithin(root);
    if (at === null) return () => false;
    if (at === "") return () => true;
    const own = foldForMatch(at, true); // without regard to case everywhere: too much is the safe side here
    return relPath => {
        const path = foldForMatch(relPath, true);
        return path === own || path.startsWith(`${own}/`);
    };
}

/**
 * The copies of the CLI's settings among these paths on dosya. Earlier
 * versions uploaded them with a home folder, and each holds an API key.
 */
export function settingsAmong(root: string, paths: Iterable<string>): string[] {
    const at = configDirWithin(root);
    const own = at === null ? null : foldForMatch(at === "" ? "config.json" : `${at}/config.json`, true);
    return [...paths].filter(p => /(^|\/)\.dosya\/config\.json$/.test(p) || (own !== null && foldForMatch(p, true) === own)).sort();
}

export function describeSettingsOnDosya(paths: string[]): string | null {
    if (paths.length === 0) return null;
    return `dosya holds a copy of the CLI's settings, with an API key in plain text: ${paths.join(", ")}. An earlier version uploaded it. `
        + "Delete that folder on dosya, then create a new API key, log in with it (dosya auth login) and revoke the old one.";
}
