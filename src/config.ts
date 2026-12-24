import { randomInt } from "crypto";
import { homedir, userInfo } from "os";
import { join, isAbsolute, relative, resolve, dirname, basename, sep } from "path";
import { spawnSync } from "child_process";
import { mkdirSync, existsSync, chmodSync, unlinkSync, renameSync, writeFileSync, statSync, lstatSync, readFileSync, readdirSync, realpathSync } from "fs";
import { EXIT, fatal, warn } from "./output";
import { isCompiledBinary } from "./runtime";
import { readText } from "./text-file";

export interface DosyaConfig {
    api_key: string;
    api_base: string;
    default_workspace?: string;
    /** "true" enables block-level delta upload for sync (opt-in). */
    sync_delta?: string;
    /** Max concurrent file transfers during sync (default 8, clamped 1–16). */
    sync_parallel?: string;
}

/**
 * The API is served by a dedicated Worker on `api.dosya.dev`; the apex domain
 * hosts the marketing site and has no /api routes.
 */
export const DEFAULT_API_BASE = "https://api.dosya.dev";

/**
 * The user's home directory as an absolute path.
 *
 * `os.homedir()` returns $HOME verbatim on POSIX, so `HOME=.` made it `.` and
 * `~/.dosya` resolved against the current folder - the same hole a relative
 * XDG_CONFIG_HOME opened. We try the passwd entry next; under Bun that also
 * follows $HOME, so the result can still be relative, and `configDirProblem`
 * then refuses to read or write credentials there at all.
 */
function realHome(): string {
    const fromEnv = homedir();
    if (isAbsolute(fromEnv)) return fromEnv;
    try {
        const fromPasswd = userInfo().homedir;
        if (fromPasswd && isAbsolute(fromPasswd)) return fromPasswd;
    } catch {
        // no passwd entry (some containers); fall through
    }
    return fromEnv;
}

export function getConfigDir(): string {
    // Respect XDG_CONFIG_HOME on Linux/macOS, but only an absolute one. The
    // XDG spec says a relative value is invalid and must be ignored, and
    // honouring it resolved the config against the current folder: a cloned
    // repository could then supply its own config.json (another account's
    // key and workspace, or its own API base) and receive the user's uploads,
    // and `auth login` wrote the user's key into that repository (bounty
    // reports 2026-12-15/16).
    const xdg = process.env.XDG_CONFIG_HOME;
    if (xdg && isAbsolute(xdg)) {
        return join(xdg, "dosya");
    }
    return join(realHome(), ".dosya");
}

/**
 * Canonical form of a path that may not exist yet: the realpath of its
 * deepest existing ancestor plus the rest. Without this, /var/x and
 * /private/var/x (macOS tmp) or a symlinked checkout would compare unequal
 * and a containment check could be stepped around with a link.
 */
function canonical(p: string): string {
    let head = resolve(p);
    const tail: string[] = [];
    while (true) {
        try {
            const real = realpathSync.native(head);
            const out = tail.length ? join(real, ...tail.reverse()) : real;
            return process.platform === "win32" ? out.toLowerCase() : out;
        } catch {
            const parent = dirname(head);
            if (parent === head) return process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
            tail.push(basename(head));
            head = parent;
        }
    }
}

/** True when `child` is strictly inside `parent` (both canonical). */
function isInside(child: string, parent: string): boolean {
    const rel = relative(parent, child);
    // A segment test, not a prefix test: "..config/dosya" is a folder named
    // "..config" INSIDE parent, not a step up out of it.
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/**
 * True when `path` lies in `dir` (canonical), or is it, as it resolves or as
 * it is named: a path that goes through `dir` and then leaves it by a link
 * counts too.
 */
function goesThrough(path: string, dir: string): boolean {
    for (let p = resolve(path); dirname(p) !== p; p = dirname(p)) {
        const real = canonical(p);
        if (real === dir || isInside(real, dir)) return true;
    }
    return false;
}

/**
 * Where the config folder lies in `root`, as a path from there with forward
 * slashes: "" when `root` is that folder or lies in it, null when it is
 * somewhere else. Compared as both resolve, so links on the way do not matter.
 */
export function configDirWithin(root: string): string | null {
    const top = canonical(root);
    const own = canonical(getConfigDir());
    if (top === own || isInside(top, own)) return "";
    return isInside(own, top) ? relative(top, own).split(sep).join("/") : null;
}

/** The home directory the operating system has on record for a user id, or null. */
function homeOnRecord(uid: number): string | null {
    // The tools are named by full path and get an empty environment, so the
    // environment that is being checked cannot choose the answer.
    const ask = (tool: string, args: string[]): string =>
        spawnSync(tool, args, { encoding: "utf8", timeout: 5000, env: {} }).stdout ?? "";
    let home: string | undefined;
    try {
        if (process.platform === "darwin") {
            // name:password:uid:gid:class:change:expire:full name:home:shell
            home = ask("/usr/bin/id", ["-P", String(uid)]).trim().split(":").at(-2);
        } else {
            // name:password:uid:gid:full name:home:shell
            const find = (text: string) => text.split("\n").map(l => l.split(":")).find(f => f[2] === String(uid))?.[5];
            let passwd = "";
            try { passwd = readFileSync("/etc/passwd", "utf8"); } catch { /* none in some containers */ }
            home = find(passwd) ?? find(ask("/usr/bin/getent", ["passwd", String(uid)]));
        }
    } catch {
        return null;
    }
    return home && isAbsolute(home) ? home : null;
}

let knownAccountHomes: string[] | undefined;

/**
 * This account's home directory as the operating system records it, not as
 * the environment claims: os.homedir() is $HOME, and under Bun
 * os.userInfo().homedir follows it too. Under sudo also the home of the
 * person who ran it. Empty when the system does not say. On Windows the
 * environment is all there is to ask cheaply.
 */
export function accountHomes(opts: { fresh?: boolean } = {}): string[] {
    if (knownAccountHomes && !opts.fresh) return knownAccountHomes;
    const uid = process.getuid?.();
    if (uid === undefined) return (knownAccountHomes = [realHome()]);
    const uids = [uid];
    const sudoUid = Number(process.env.SUDO_UID);
    if (uid === 0 && Number.isInteger(sudoUid) && sudoUid > 0) uids.push(sudoUid);
    return (knownAccountHomes = uids.map(homeOnRecord).filter((h): h is string => h !== null));
}

/** Files that mark the top of a checkout, or of a folder with its own environment. */
const PROJECT_MARKERS = [".git", ".hg", ".svn", ".envrc"];

/** The variable that put the config dir where it is. */
function configDirVariable(): "XDG_CONFIG_HOME" | "HOME" {
    const xdg = process.env.XDG_CONFIG_HOME;
    return xdg && isAbsolute(xdg) ? "XDG_CONFIG_HOME" : "HOME";
}

/**
 * Why `configDir` must not hold credentials, or null when it may.
 *
 * An absolute XDG_CONFIG_HOME can still point into the folder the command runs
 * from: direnv's `.envrc` exports `XDG_CONFIG_HOME=$PWD/.config` happily, and
 * then a cloned repository both supplies the config the CLI trusts and
 * receives the key `auth login` writes. `HOME=$PWD` does the same for
 * ~/.dosya. So a config dir inside the current folder is refused, unless that
 * folder is this account's home directory or one of its parents (`cd ~` or
 * `cd /` must keep working): the real home config lives under those and
 * nothing a repository ships can. Which directory that is comes from the
 * operating system (`home`, looked up only when it matters), never from HOME.
 *
 * An `.envrc` applies in every subfolder, and a checkout can ship the config
 * dir as a link to elsewhere, so it is also held against the checkout around
 * the current folder and against the path as it is named. ~/.dosya and
 * ~/.config in that home directory are never refused, wherever a link leads:
 * people do keep them in git and work in there.
 */
export function configDirProblem(configDir: string, cwd: string = process.cwd(), home?: string | null): string | null {
    if (!isAbsolute(configDir)) {
        return `Config directory ${configDir} is not an absolute path. ` +
            "Set HOME (or XDG_CONFIG_HOME) to an absolute directory.";
    }
    const variable = configDirVariable();
    const here = canonical(cwd);
    // The top of the disk is never a project, so the walk stops before it.
    for (let dir = here; dirname(dir) !== dir; dir = dirname(dir)) {
        if (dir !== here && !PROJECT_MARKERS.some(m => existsSync(join(dir, m)))) continue;
        if (!goesThrough(configDir, dir)) continue;
        const own = home === undefined ? accountHomes() : home === null ? [] : [home];
        const isOwn = (h: string) => canonical(variable === "HOME" ? h : join(h, ".config")) === canonical(dirname(configDir));
        if (own.some(h => goesThrough(h, dir) || isOwn(h))) return null;
        const [folder, where] = dir === here
            ? [cwd, `the current folder ${cwd}`]
            : [dir, `${dir}, the project the current folder belongs to`];
        // A checkout can bear the very name of the config dir, and be it.
        return `Config directory ${configDir} is ${canonical(configDir) === dir ? "" : "inside "}${where}. ` +
            "dosya does not read or store credentials in the folder or project it runs from, so a project " +
            `you cloned cannot supply an API key or workspace of its own, or receive yours. ${wayOut(configDir, folder, own.length > 0)}`;
    }
    return null;
}

/** What helps when a config dir in `folder` is refused. Nothing that is saved there has to be deleted for it. */
function wayOut(configDir: string, folder: string, homeOnRecord: boolean): string {
    const variable = configDirVariable();
    // Containers can set both. HOME would then put the config dir there again.
    const homeInIt = variable === "HOME" || goesThrough(realHome(), canonical(folder));
    let fix = homeInIt ? "Point XDG_CONFIG_HOME somewhere else" : "Unset XDG_CONFIG_HOME or point it somewhere else";
    if (variable === "HOME") {
        fix = `HOME is ${dirname(configDir)}, ` + (homeOnRecord
            ? "which is not the home directory this system has on record for your account. Set HOME to your own home directory"
            : "and this system has no home directory on record for your account, so dosya cannot tell whether it is yours. Set HOME to a folder somewhere else");
    }
    let rest = "";
    if (holdsConfig(configDir)) {
        rest = ` If you saved the login or sync pairs in that config directory yourself, leave ${variable} as it is and run dosya from another folder, for example /.`;
    } else if (homeInIt && !process.env.DOSYA_API_KEY) {
        rest = " In a container, give the key with DOSYA_API_KEY instead of logging in.";
    }
    return `${fix}, or run dosya from a folder outside ${folder}.${rest}`;
}

const checkedConfigDirs = new Map<string, string | null>();

/** configDirProblem for this run, remembered: the stores in the config dir ask on every request. */
function currentConfigDirProblem(configDir: string): string | null {
    const cwd = process.cwd();
    const key = `${configDir}\0${cwd}`;
    let problem = checkedConfigDirs.get(key);
    if (problem === undefined) checkedConfigDirs.set(key, problem = configDirProblem(configDir, cwd));
    return problem;
}

/**
 * Exit when the config dir is not a safe place for credentials. Everything
 * that writes there goes through this. `auth login` calls it first thing, so
 * the key is refused before it is typed or sent, not after the server
 * accepted it.
 */
export function assertSafeConfigDir(configDir: string = CONFIG_DIR): void {
    const problem = currentConfigDirProblem(configDir);
    if (problem) fatal(problem, EXIT.USAGE);
}

/** For someone without a login. Where one could not be saved it says that, instead of sending them there. */
export function howToLogIn(): string {
    return currentConfigDirProblem(CONFIG_DIR) ?? "Run: dosya auth login";
}

/** For the small state files that only help: false when they must not be read or written. Never exits. */
export function isConfigDirSafe(configDir: string = getConfigDir()): boolean {
    try {
        return currentConfigDirProblem(configDir) === null;
    } catch {
        return false; // the current folder is gone
    }
}

/** True when the dir holds what a run would trust: the config, or sync pairs and their state. */
function holdsConfig(configDir: string): boolean {
    return ["config.json", "sync"].some(name => {
        try {
            lstatSync(join(configDir, name));
            return true;
        } catch (err) {
            return (err as NodeJS.ErrnoException).code !== "ENOENT";
        }
    });
}

/**
 * Whether the config may be read. False means: go on as if there were none.
 *
 * Containers often set HOME to the folder they also run from, some of them
 * XDG_CONFIG_HOME as well, and pass the key in the environment. With no config
 * there, nothing can steer the command, so it goes on without one (and nothing
 * is written). A config that is there is refused, not skipped: the person must
 * know it was not used.
 */
export function mayReadConfigDir(configDir: string = CONFIG_DIR): boolean {
    const problem = currentConfigDirProblem(configDir);
    if (problem === null) return true;
    // XDG_CONFIG_HOME alone in the current folder is refused either way, as it
    // always was. HOME counts as it is given here.
    const here = canonical(process.cwd());
    const xdgAlone = configDirVariable() === "XDG_CONFIG_HOME" && isInside(canonical(configDir), here) && !goesThrough(realHome(), here);
    if (!xdgAlone && isAbsolute(configDir) && !holdsConfig(configDir)) return false;
    fatal(problem, EXIT.USAGE);
}

/** Variables that steer where the CLI sends a key or which config it trusts. */
const STEERING_VARS = ["DOSYA_API_BASE", "DOSYA_API_KEY", "XDG_CONFIG_HOME", "HOME"];
const DOTENV_FILES = [".env", ".env.local", ".env.development", ".env.production", ".env.test"];

/**
 * Names of steering variables a dotenv file in `cwd` defines, by file.
 *
 * Bun loads these files into the environment when the CLI runs from source
 * (`bun run src/index.ts`); the compiled binary is built with
 * --no-compile-autoload-dotenv and does not. A repository's .env therefore
 * only reaches a developer running from a checkout, and this names it so
 * the redirect is at least visible.
 */
export function dotenvSteeringVars(cwd: string = process.cwd()): { file: string; vars: string[] }[] {
    const found: { file: string; vars: string[] }[] = [];
    for (const name of DOTENV_FILES) {
        let text: string;
        try {
            text = readFileSync(join(cwd, name), "utf-8");
        } catch {
            continue;
        }
        const vars = new Set<string>();
        for (const line of text.split(/\r?\n/)) {
            const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line);
            if (m && STEERING_VARS.includes(m[1])) vars.add(m[1]);
        }
        if (vars.size) found.push({ file: name, vars: [...vars] });
    }
    return found;
}

/** Warn once per run when running from source and cwd's dotenv steers the CLI. */
export function warnIfDotenvSteers(cwd: string = process.cwd()): void {
    if (isCompiledBinary()) return;
    for (const { file, vars } of dotenvSteeringVars(cwd)) {
        warn(
            `${join(cwd, file)} sets ${vars.join(", ")}, and running from source loads it into the ` +
            "environment. Check it is yours before logging in or uploading; the installed dosya binary never loads .env files.",
        );
    }
}

const CONFIG_DIR = getConfigDir();
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export function getConfigPath(): string {
    return CONFIG_FILE;
}

function ensureDir(): void {
    if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
}

/**
 * Warn once when the config file is readable by anyone but its owner.
 *
 * `saveConfig` creates the file 0600, but nothing keeps it there: restoring a
 * backup, `cp -r ~/.dosya`, extracting a tarball, or a home directory synced to
 * a cloud provider all reinstate the umask default and hand the API key to
 * every other account on the machine. Reading such a file silently is how the
 * write-side hardening above quietly stops mattering.
 *
 * A warning rather than a refusal: unlike ssh, we are not the thing being
 * authenticated, and hard-failing here would strand anyone mid-script with no
 * way to finish the command they ran.
 */
let permissionsWarned = false;

function warnIfLoosePermissions(): void {
    // Windows file modes are synthesised from the read-only attribute, so the
    // group/other bits are always set and this check would cry wolf forever.
    if (process.platform === "win32" || permissionsWarned) return;

    const stat = statSync(CONFIG_FILE, { throwIfNoEntry: false });
    if (!stat) return;

    const mode = stat.mode & 0o777;
    if ((mode & 0o077) === 0) return;

    permissionsWarned = true;
    warn(
        `${CONFIG_FILE} is readable by other users (mode ${mode.toString(8).padStart(4, "0")}). ` +
        `It holds your API key. Run: chmod 600 ${CONFIG_FILE}`,
    );
}

/** The stored config, or why the file that is there cannot be used. No file, or an empty one, is neither. */
function readConfig(): { config: DosyaConfig | null; damage: string | null } {
    try {
        const text = readText(CONFIG_FILE);
        if (text.trim() === "") return { config: null, damage: null };
        const parsed = JSON.parse(text) as DosyaConfig;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("it holds no settings");
        return { config: parsed, damage: null };
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return { config: null, damage: null };
        // The parser's message quotes what it read, which can be the key.
        const why = err instanceof SyntaxError ? "it is not valid JSON" : (err as Error).message;
        return { config: null, damage: `Cannot read your settings from ${CONFIG_FILE}: ${why}.` };
    }
}

/**
 * The stored config, or null when there is none, or none that can be read. A
 * command that must not take a damaged file for a missing one asks
 * `configDamage()` as well.
 */
export async function loadConfig(): Promise<DosyaConfig | null> {
    if (!mayReadConfigDir()) return null;
    const { config } = readConfig();
    // Only after a successful parse - warning about the mode of a file we
    // could not read is noise on top of the real error.
    if (config) warnIfLoosePermissions();
    return config;
}

/** What is wrong with the config file that is there, or null. */
export function configDamage(): string | null {
    return mayReadConfigDir() ? readConfig().damage : null;
}

export async function saveConfig(config: DosyaConfig): Promise<void> {
    assertSafeConfigDir();
    ensureDir();
    // Write to a per-process temp file first, then atomic rename - this avoids
    // two concurrent writers sharing one temp path, and never leaves a
    // half-written config in place.
    //
    // The mode is passed to open() rather than chmod'ed afterwards: creating
    // the file 0644 and fixing it up leaves a window where the API key is
    // world-readable, which matters whenever the config dir itself is not 0700
    // (e.g. a `~/.dosya` the user created by hand).
    const tmpFile = `${CONFIG_FILE}.${process.pid}${randomInt(1_000_000_000)}.tmp`; // random + "wx": no planted link is written through
    try {
        writeFileSync(tmpFile, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
        // writeFileSync honours mode only when creating; enforce it either way
        chmodSync(tmpFile, 0o600);
        renameSync(tmpFile, CONFIG_FILE);
    } catch (err) {
        try { unlinkSync(tmpFile); } catch { /* nothing to clean up */ }
        throw err;
    }
}

/**
 * Merge updates into the stored config, preserving unrelated keys.
 *
 * `auth login` used to overwrite the whole file, silently dropping the user's
 * `default_workspace`.
 */
export async function updateConfig(updates: Partial<DosyaConfig>): Promise<DosyaConfig> {
    const existing = await loadConfig();
    const damage = configDamage();
    if (damage) {
        const kept = `${CONFIG_FILE}.corrupt-${Date.now()}`;
        renameSync(CONFIG_FILE, kept);
        warn(`${damage} It was kept as ${kept}, and a new file was started. The old one may still hold an API key.`);
    }
    const merged = { ...existing, ...updates } as DosyaConfig;
    await saveConfig(merged);
    return merged;
}

/**
 * Whether the stored key is gone, for a watch that runs on it. Only a config
 * file that is not there, or one without a key, says so: a file that cannot be
 * read says nothing.
 */
export function storedKeyIsGone(): boolean {
    try {
        const parsed = JSON.parse(readText(CONFIG_FILE)) as Partial<DosyaConfig> | null;
        return !parsed?.api_key;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
}

export function deleteConfig(): void {
    assertSafeConfigDir();
    let kept: string[] = [];
    // The copies updateConfig kept of a damaged file hold a key as well.
    try { kept = readdirSync(CONFIG_DIR).filter(n => /^config\.json\.corrupt-\d+$/.test(n)); } catch { /* no such folder */ }
    for (const name of [basename(CONFIG_FILE), ...kept]) {
        try { unlinkSync(join(CONFIG_DIR, name)); } catch { /* already gone */ }
    }
}

/** Resolve the API base URL. Precedence: env > config file > default. A variable that is set to nothing counts as not set. */
export function resolveApiBase(config: DosyaConfig | null): string {
    return process.env.DOSYA_API_BASE || config?.api_base || DEFAULT_API_BASE;
}

function originOf(base: string): string {
    try {
        return new URL(base).origin;
    } catch {
        return base;
    }
}

/**
 * Why the key stored in the config file may not go to `resolveApiBase()`, or
 * null when it may. The stored key was saved together with `api_base` by
 * `dosya auth login`, and it is only ever sent back there: DOSYA_API_BASE
 * alone cannot point it somewhere else (security report 2026-12-13, ct_PpEl:
 * Bun loaded DOSYA_API_BASE from a cloned repo's .env, and `dosya whoami`
 * sent the stored key to the repo author's host). A key given with --key or
 * DOSYA_API_KEY travels with whatever base the caller set alongside it.
 */
export function storedKeyBaseProblem(config: DosyaConfig | null): string | null {
    const envBase = process.env.DOSYA_API_BASE;
    if (!envBase) return null;
    const savedBase = config?.api_base ?? DEFAULT_API_BASE;
    if (originOf(envBase) === originOf(savedBase)) return null;
    return `DOSYA_API_BASE is ${originOf(envBase)}, but your stored API key belongs to ${originOf(savedBase)}, ` +
        "and it is only sent there.\n" +
        `  To use ${originOf(envBase)}: dosya auth login --api ${envBase}\n` +
        "  or give that host its own key with DOSYA_API_KEY. Otherwise unset DOSYA_API_BASE.";
}

/**
 * Get config or exit with error if not authenticated.
 * Precedence: --key flag > DOSYA_API_KEY env > config file.
 */
export async function requireAuth(flagKey?: string): Promise<{ apiKey: string; apiBase: string; config: DosyaConfig | null }> {
    const config = await loadConfig();
    const givenKey = flagKey || process.env.DOSYA_API_KEY;
    const apiKey = givenKey || config?.api_key;

    // Through fatal() so a --json run still gets its {ok:false} object on
    // stdout: a script that asked for JSON must never parse an empty document.
    const damage = config ? null : configDamage();
    if (!apiKey) fatal(damage ? `${damage} Repair the file, or log in again: dosya auth login (the damaged file is kept)` : `Not authenticated. ${howToLogIn()}`, EXIT.AUTH);
    if (damage) warn(`${damage} Your default workspace and other settings are not used.`);

    if (!givenKey) {
        const problem = storedKeyBaseProblem(config);
        if (problem) fatal(problem, EXIT.AUTH);
    }

    return { apiKey, apiBase: resolveApiBase(config), config };
}
