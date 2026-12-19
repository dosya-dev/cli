import { randomInt } from "crypto";
import { homedir, userInfo } from "os";
import { join, isAbsolute, relative, resolve, dirname, basename, sep } from "path";
import { mkdirSync, existsSync, chmodSync, unlinkSync, renameSync, writeFileSync, statSync, readFileSync, realpathSync } from "fs";
import { EXIT, fatal, warn } from "./output";
import { isCompiledBinary } from "./runtime";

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

/** True when `child` is strictly inside `parent` (both absolute). */
function isInside(child: string, parent: string): boolean {
    const rel = relative(canonical(parent), canonical(child));
    // A segment test, not a prefix test: "..config/dosya" is a folder named
    // "..config" INSIDE parent, not a step up out of it.
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/**
 * Why `configDir` must not hold credentials, or null when it may.
 *
 * An absolute XDG_CONFIG_HOME can still point into the folder the command runs
 * from: direnv's `.envrc` exports `XDG_CONFIG_HOME=$PWD/.config` happily, and
 * then a cloned repository both supplies the config the CLI trusts and
 * receives the key `auth login` writes. So a config dir inside the current
 * folder is refused unless the current folder is the home directory itself or
 * one of its parents (`cd ~` or `cd /` must keep working), because the real
 * home config lives under those and nothing a repository ships can.
 */
export function configDirProblem(configDir: string, cwd: string = process.cwd(), home: string = realHome()): string | null {
    if (!isAbsolute(configDir)) {
        return `Config directory ${configDir} is not an absolute path. ` +
            "Set HOME (or XDG_CONFIG_HOME) to an absolute directory.";
    }
    if (!isInside(configDir, cwd)) return null;
    // cwd is the home directory or an ancestor of it - the normal place for ~/.dosya
    if (canonical(cwd) === canonical(home) || isInside(home, cwd)) return null;
    return `Config directory ${configDir} is inside the current folder ${cwd}. ` +
        "dosya does not read or store credentials in the folder it runs from, so a project " +
        "you cloned cannot supply an API key or workspace of its own, or receive yours. " +
        "Unset XDG_CONFIG_HOME (or point it outside this folder), or run dosya from another directory.";
}

/**
 * Exit when the resolved config dir is not a safe place for credentials.
 * `loadConfig`/`saveConfig` call it; `auth login` calls it first thing, so the
 * key is refused before it is typed or sent, not after the server accepted it.
 */
export function assertSafeConfigDir(): void {
    const problem = configDirProblem(CONFIG_DIR);
    if (problem) fatal(problem, EXIT.USAGE);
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

export async function loadConfig(): Promise<DosyaConfig | null> {
    assertSafeConfigDir();
    try {
        const text = await Bun.file(CONFIG_FILE).text();
        const parsed = JSON.parse(text) as DosyaConfig;
        // Only after a successful parse - warning about the mode of a file we
        // could not read is noise on top of the real error.
        warnIfLoosePermissions();
        return parsed;
    } catch {
        return null;
    }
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
    const merged = { ...existing, ...updates } as DosyaConfig;
    await saveConfig(merged);
    return merged;
}

export function deleteConfig(): void {
    try {
        unlinkSync(CONFIG_FILE);
    } catch {
        // already gone
    }
}

/** Resolve the API base URL. Precedence: env > config file > default. */
export function resolveApiBase(config: DosyaConfig | null): string {
    return process.env.DOSYA_API_BASE ?? config?.api_base ?? DEFAULT_API_BASE;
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
    const givenKey = (flagKey || undefined) ?? process.env.DOSYA_API_KEY;
    const apiKey = givenKey ?? config?.api_key;

    // Through fatal() so a --json run still gets its {ok:false} object on
    // stdout: a script that asked for JSON must never parse an empty document.
    if (!apiKey) fatal("Not authenticated. Run: dosya auth login", EXIT.AUTH);

    if (givenKey === undefined) {
        const problem = storedKeyBaseProblem(config);
        if (problem) fatal(problem, EXIT.AUTH);
    }

    return { apiKey, apiBase: resolveApiBase(config), config };
}
