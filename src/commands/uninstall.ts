import { basename, dirname, join, relative, sep } from "path";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync } from "fs";
import { assertSafeConfigDir, getConfigPath, type DosyaConfig } from "../config";
import { isCompiledBinary } from "../runtime";
import { log, warn, fatal, EXIT } from "../output";
import { installedProgram, isRefused, removeProgram, REFUSED } from "./windows-program";
import { decodeText } from "../text-file";
import { backgroundWatcher, stopBackgroundWatcher } from "../sync/background";

const HELP = `Uninstall the dosya CLI.

Usage: dosya uninstall [flags]

Flags:
  --force, -f   Skip confirmation prompt
  --help, -h    Show help

This removes the dosya binary and what dosya keeps in its config directory
(login, settings, sync pairs). Anything else in that directory stays.`;

export function uninstallHelp(): void {
    console.log(HELP);
}

/** What stands at `path` itself: a link is a link, wherever it leads. Null when there is nothing. */
function typeOf(path: string): "file" | "folder" | "link" | "other" | null {
    try {
        const st = lstatSync(path);
        return st.isSymbolicLink() ? "link" : st.isDirectory() ? "folder" : st.isFile() ? "file" : "other";
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw err;
    }
}

/**
 * What a file says, or null when it is too big for a config, or no file at
 * all: a pipe would never answer. Throws when it cannot be read.
 *
 * Editors on Windows put a byte order mark in front. loadConfig takes a file
 * with any of these marks, so such a config is one the CLI works with.
 */
function textOf(file: string): string | null {
    const st = statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const bytes = readFileSync(file);
    return decodeText(bytes);
}

/** The JSON object in a file, or null when it holds anything else. */
function jsonObject(file: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(textOf(file) ?? "");
        return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/** Every key the CLI writes to its config, typed so that a new one cannot be forgotten here. */
const CONFIG_KEYS: Record<keyof DosyaConfig, true> = {
    api_key: true, api_base: true, default_workspace: true, sync_delta: true, sync_parallel: true,
};

function isCliConfig(file: string): boolean {
    const keys = Object.keys(jsonObject(file) ?? {});
    return keys.length > 0 && keys.every(k => Object.hasOwn(CONFIG_KEYS, k));
}

/** True when a file holds sync pairs, or an emptied list of them. */
function isSyncConfig(file: string): boolean {
    const pairs = jsonObject(file)?.pairs;
    return Array.isArray(pairs) && pairs.every(p => typeof p?.id === "string" && typeof p.remoteWorkspaceId === "string");
}

/** True for what a file manager drops into any folder, and for a config or list of pairs that was emptied. */
function isLitter(configDir: string, path: string): boolean {
    if (typeOf(path) !== "file") return false;
    if (/^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(basename(path))) return true;
    if (!/^(config\.json(\.tmp)?|sync[\\/]config\.json)$/.test(relative(configDir, path))) return false;
    try {
        return /^\s*(\{\s*\}\s*)?$/.test(textOf(path) ?? "too big");
    } catch {
        return false;
    }
}

/**
 * Delete what the CLI wrote in its config dir, and the dir once it is empty.
 * Returns how many files went, and the paths of what stays.
 *
 * The dir is only a name: XDG_CONFIG_HOME=~/Projects makes it ~/Projects/dosya,
 * which can be a source folder, and other apps may keep files there. So a file
 * goes only when its name is one of ours, for names any project uses also when
 * its content is, and nothing is reached through a link.
 */
function removeOwnFiles(configDir: string): { removed: number; left: string[] } {
    const folders: string[] = [];
    const found: string[] = [];
    const look = (dir: string, isOwn: (name: string, path: string) => boolean): boolean => {
        if (typeOf(dir) !== "folder") return false;
        folders.unshift(dir); // the deepest first, for the removal below
        for (const name of readdirSync(dir)) {
            const path = join(dir, name);
            if (typeOf(path) === "file" && isOwn(name, path)) found.push(path);
        }
        return true;
    };

    // The .tmp files are what a killed run leaves behind.
    look(configDir, (name, path) =>
        /^(config\.json\.corrupt-\d+|device-id\.json|d1-bookmark\.json(\.lock)?|(config|device-id|d1-bookmark)\.json\.\d+\.tmp)$/.test(name) ||
        (/^config\.json(\.tmp)?$/.test(name) && isCliConfig(path)));

    const sync = join(configDir, "sync");
    const inSync = look(sync, (name, path) =>
        /^(config\.json\.\d+\.tmp|watch\.(pid|\d+\.ready))$/.test(name) ||
        (name === "config.json" && isSyncConfig(path)));
    if (inSync) {
        look(join(sync, "state"), name => /^[0-9a-f]{12}\.(damaged|json(\.corrupt-\d+|\.\d+\.tmp)?)$/.test(name));
        // Any program can keep a watch.log: it is ours where other files are.
        const logFile = join(sync, "watch.log");
        if (found.length > 0 && typeOf(logFile) === "file") found.push(logFile);
    }

    for (const path of found) {
        try {
            unlinkSync(path);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
    }
    const stays = () => folders.flatMap(dir => readdirSync(dir).map(name => join(dir, name))).filter(path => !folders.includes(path));
    // Litter alone does not keep the folder. Next to anything else it stays:
    // the folder is somebody's then, and an empty file can be part of it.
    const litter = stays();
    if (litter.every(path => isLitter(configDir, path))) {
        for (const path of litter) {
            try { unlinkSync(path); } catch { /* it is named with what stays */ }
        }
    }
    const left = stays();
    for (const dir of folders) {
        try { rmdirSync(dir); } catch { /* something else is in it, or it may not be removed */ }
    }
    return { removed: found.length, left };
}

/** An API key, or whatever a config file holds in its place. */
const API_KEY = /dos_[0-9A-Za-z]{32}|"api_key"\s*:\s*"[^"]/;

/**
 * Name every file still in the config dir that holds an API key: a config we
 * could not place, or the copy an editor made of it, which is not ours to
 * delete. Whoever uninstalls takes the key for gone.
 */
function warnAboutKeys(configDir: string): void {
    const unread = (path: string, err: unknown) => {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes((err as NodeJS.ErrnoException).code ?? "")) return; // nothing is there
        warn(`Your API key may still be stored in ${path}, which could not be read. Delete it if this computer should not keep that key.`);
    };
    let names: string[] = [];
    try { names = readdirSync(configDir).sort(); } catch (err) { unread(configDir, err); }
    for (const name of names) {
        const path = join(configDir, name);
        try {
            // Without the zero bytes a copy in any UTF-16, or an editor's swap file, reads like the rest.
            if (!API_KEY.test((textOf(path) ?? "").replaceAll("\0", ""))) continue;
            const file = typeOf(path) === "link" ? realpathSync(path) : path;
            warn(`Your API key is still stored in ${file}. Delete that file if this computer should not keep it.`);
        } catch (err) {
            unread(path, err);
        }
    }
}

/** Clear the config dir and say what was removed and what was left. */
function clearConfigDir(configDir: string): void {
    const type = typeOf(configDir);
    if (type === null) return;
    try {
        if (type === "folder") {
            const { removed, left } = removeOwnFiles(configDir);
            if (typeOf(configDir) === null) {
                log(`Removed ${configDir}`);
                return;
            }
            if (removed > 0) log(`Removed dosya's own files from ${configDir}`);
            const names = left.map(path => relative(configDir, path) + (typeOf(path) === "folder" ? sep : "")).sort();
            const shown = names.length > 12 ? [...names.slice(0, 10), `and ${names.length - 10} more`] : names;
            if (names.length > 0) log(`Left in ${configDir}, because dosya only removes files it knows are its own: ${shown.join(", ")}`);
        } else {
            const what = type !== "link" ? "not a folder" : existsSync(configDir) ? `a link to ${realpathSync(configDir)}` : "a link";
            log(`${configDir} is ${what}, so nothing was removed there. Delete it yourself if you no longer need it.`);
        }
    } finally {
        warnAboutKeys(configDir); // also when a removal failed half way
    }
}

export async function uninstall(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { uninstallHelp(); return; }
    assertSafeConfigDir();

    const isForce = flags.force !== undefined;

    // process.execPath is the bun interpreter when running from source -
    // deleting it would remove the user's Bun installation.
    const compiled = isCompiledBinary();
    const onWindows = process.platform === "win32";
    const binaryPath = !compiled ? null : onWindows ? installedProgram(process.execPath) : process.execPath;
    const configDir = dirname(getConfigPath());

    if (!compiled) {
        log("Running from source - only dosya's files in the config directory will be removed.");
    }

    if (!isForce) {
        if (!process.stdin.isTTY) {
            fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
        }

        const target = binaryPath ? "the dosya binary and its files" : "dosya's files";
        process.stdout.write(`This will remove ${target} in ${configDir}. Continue? [y/N] `);

        const reader = Bun.stdin.stream().getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        const answer = new TextDecoder().decode(value ?? new Uint8Array()).trim().toLowerCase();

        if (answer !== "y" && answer !== "yes") {
            log("Cancelled.");
            return;
        }
    }

    // Before the files go: the watcher would write its own again, and the file
    // that says which process it is goes with them.
    const watcher = backgroundWatcher();
    if (watcher) {
        if (await stopBackgroundWatcher(watcher)) log(`Stopped the background sync (pid ${watcher.pid}).`);
        else warn(`the background sync (pid ${watcher.pid}) could not be stopped and goes on. End that process to stop it.`);
    }
    clearConfigDir(configDir);

    if (!binaryPath) {
        if (typeOf(configDir) === null) log("dosya config removed.");
        return;
    }

    if (onWindows) {
        uninstallOnWindows(binaryPath);
        return;
    }

    try {
        rmSync(binaryPath, { force: true });
        log(`Removed ${binaryPath}`);
    } catch {
        console.error(`Could not remove ${binaryPath} - try: sudo rm ${binaryPath}`);
        process.exit(EXIT.ERROR);
    }

    log("dosya CLI uninstalled.");
}

/** The same end on Windows, which keeps the file of a program for as long as it runs. */
function uninstallOnWindows(binaryPath: string): void {
    let left: string[];
    try {
        left = removeProgram(binaryPath);
    } catch (err) {
        if (!isRefused(err)) fatal(`Could not remove ${binaryPath}: ${(err as Error).message}`, EXIT.ERROR);
        fatal(
            `Could not remove ${binaryPath}. ${REFUSED}\n` +
            `  Try again in a minute. If that does not help, delete that file yourself, or open a terminal\n` +
            `  with "Run as administrator" and run: dosya uninstall --force`,
            EXIT.ERROR,
        );
    }
    log(`Removed ${binaryPath}`);
    if (left.length > 0) {
        log(`Windows does not delete a program while it runs. Once dosya is no longer running, you can delete what is left of it: ${left.join(", ")}`);
    }
    log("dosya CLI uninstalled.");
}
