import { spawnSync } from "child_process";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { getConfigDir, mayReadConfigDir } from "../config";
import { syncDir } from "./config";

/** The watcher `sync watch --daemon` left running, as the other commands see it. */
export interface BackgroundWatcher {
    pid: number;
    /** It was given its key (--key or DOSYA_API_KEY), so it does not depend on the stored one. */
    ownKey: boolean;
    /** A process with this pid runs, but this system does not say which one. Never signalled. */
    unsure?: true;
}

export function daemonPaths(): { pid: string; log: string } {
    // Exits when the config dir is not to be trusted (see configDirProblem).
    // When there is simply nothing there, there is no watcher to find either.
    mayReadConfigDir(getConfigDir());
    return { pid: join(syncDir(), "watch.pid"), log: join(syncDir(), "watch.log") };
}

/** What one line of `ps` says about a process, or null: it is gone, or there is no such `ps` (many slim containers). */
function ps(column: string, pid: number): string | null {
    const r = spawnSync("ps", ["-o", `${column}=`, "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
    const said = (r.stdout ?? "").trim();
    return r.status === 0 && said ? said : null;
}

/**
 * When a process started, as Linux counts it, with the id of this boot: the
 * count begins again with each. Null anywhere else.
 */
function procStart(pid: number): string | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        // The second field is the name in brackets, and can hold anything.
        const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        return start ? `proc:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${start}` : null;
    } catch {
        return null;
    }
}

/**
 * Something that tells one process apart from a later one given the same pid:
 * its start time on macOS and Linux, its image name on Windows (`tasklist`).
 * Null when the process is gone or cannot be asked. `like` is an identity
 * noted earlier: the answer is of the same kind, so that the two compare.
 */
export function processIdentity(pid: number, like?: string): string | null {
    try {
        if (process.platform === "win32") {
            const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 5000 });
            const m = /^"([^"]+)","(\d+)"/m.exec(r.stdout ?? "");
            return m && Number(m[2]) === pid ? `image:${m[1].toLowerCase()}` : null;
        }
        const byPs = () => { const start = ps("lstart", pid); return start ? `start:${start}` : null; };
        if (like?.startsWith("start:")) return byPs(); // an earlier version noted it
        return procStart(pid) ?? byPs();
    } catch {
        return null;
    }
}

/** The command line of a running process, or null (not available on Windows). */
function processCommand(pid: number): string | null {
    if (process.platform === "win32") return null;
    try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim() || null;
    } catch { /* not Linux, or gone */ }
    try { return ps("command", pid); } catch { return null; }
}

/**
 * The background watcher, if one is running. A pid file outlives its process
 * (a crash, a reboot), and the number is then handed to some other process:
 * `sync stop` used to kill whatever held it. The file records the watcher's
 * identity (see processIdentity) next to its pid, and the pid counts only
 * while the process still has that identity. A file without one (an older
 * CLI, or a system that could not say) holds a bare pid: that process must at
 * least be running `sync watch`. Where nobody can tell, the watcher comes back
 * as `unsure`: taken for gone, each start would add one more.
 */
export function backgroundWatcher(pidFile: string = daemonPaths().pid): BackgroundWatcher | null {
    let text: string;
    try { text = readFileSync(pidFile, "utf8").trim(); } catch { return null; }
    let pid: number;
    let identity: string | null = null;
    let ownKey = false; // a file without this note is from an older CLI: taken for one on the stored key
    try {
        const rec = JSON.parse(text) as { pid?: unknown; identity?: unknown; ownKey?: unknown };
        pid = typeof rec === "number" ? rec : Number(rec?.pid);
        if (typeof rec === "object" && rec !== null) {
            if (typeof rec.identity === "string") identity = rec.identity;
            ownKey = rec.ownKey === true;
        }
    } catch {
        pid = Number(text);
    }
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const runs = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (!runs()) return null;
    let ours: boolean | null;
    if (identity !== null) {
        const now = processIdentity(pid, identity);
        ours = now === null ? null : now === identity;
    } else {
        const cmd = processCommand(pid);
        // Windows: the image must at least be this CLI's.
        const image = cmd === null ? processIdentity(pid) : null;
        ours = cmd !== null ? /\bsync\b/.test(cmd) && /\bwatch\b/.test(cmd)
            : image?.startsWith("image:") ? image === `image:${basename(process.execPath).toLowerCase()}` : null;
    }
    if (ours === null) return runs() ? { pid, ownKey, unsure: true } : null; // it may have ended while we asked
    return ours ? { pid, ownKey } : null;
}

export const daemonPid = (pidFile?: string): number | null => {
    const watcher = backgroundWatcher(pidFile);
    return watcher && !watcher.unsure ? watcher.pid : null;
};

/** What the pid file holds about a process. */
export const pidRecord = (pid: number, ownKey: boolean): string =>
    JSON.stringify({ pid, identity: processIdentity(pid), ...(ownKey ? { ownKey: true } : {}) });

/**
 * Take the pid file for a start that begins now. Of two that begin in the same
 * moment only one gets it: null for that one, and the watcher that is in the
 * way for the other. A file whose process is gone is moved aside first.
 */
export function claimPidFile(record: string): BackgroundWatcher | null {
    const { pid: path } = daemonPaths();
    for (let i = 0; i < 20; i++) {
        try {
            writeFileSync(path, record, { mode: 0o600, flag: "wx" });
            return null;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        let held: string;
        try { held = readFileSync(path, "utf8"); } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw err;
        }
        const watcher = backgroundWatcher(path);
        if (watcher) return watcher;
        if (held === "" && i < 10) { Bun.sleepSync(20); continue; } // it was just made, and is not written yet
        // Only the file that was looked at goes: another start may have
        // replaced it since, and then it is put back.
        const aside = `${path}.${process.pid}.old`;
        try { renameSync(path, aside); } catch { continue; }
        try {
            if (readFileSync(aside, "utf8") !== held) linkSync(aside, path);
        } catch { /* somebody has made a new one */ }
        try { unlinkSync(aside); } catch { /* nothing to clean up */ }
    }
    throw new Error(`could not write ${path}`);
}

/**
 * End the background watcher, and give it a moment to be gone, so that nothing
 * it was still writing lands after the caller has cleaned up. False when it is
 * not known to be ours, or when this user may not end it.
 */
export async function stopBackgroundWatcher(watcher: BackgroundWatcher): Promise<boolean> {
    if (watcher.unsure) return false;
    try { process.kill(watcher.pid); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    const alive = () => { try { process.kill(watcher.pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 60 && alive(); i++) await Bun.sleep(50);
    if (alive()) {
        // It waits for a share that does not answer and hears no signal.
        try { process.kill(watcher.pid, "SIGKILL"); } catch { /* gone after all */ }
        for (let i = 0; i < 20 && alive(); i++) await Bun.sleep(50);
        if (alive()) return false;
    }
    try { unlinkSync(daemonPaths().pid); } catch { /* nothing to clean up */ }
    return true;
}
