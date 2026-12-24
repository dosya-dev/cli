import { resolve as resolvePath, join } from "path";
import { statSync, existsSync, mkdirSync, openSync, closeSync, fstatSync, readSync, writeFileSync, readFileSync, renameSync, unlinkSync, rmSync } from "fs";
import { spawn } from "child_process";
import { createClient, type DosyaClient } from "../client";
import { requireAuth, assertSafeConfigDir, configDirWithin, getConfigDir } from "../config";
import { printTable, printJson, fatal, fatalError, log, warn, progressEnd, exitCodeFor, EXIT } from "../output";
import { isCompiledBinary, onInterrupt } from "../runtime";
import { confirm } from "../prompt";
import { Resolver, workspaceOf } from "../resolver";
import { CONFLICTS, MODES, describeSettingsOnDosya, pairId, loadSyncConfig, saveSyncConfig, syncDir, setPairAllowSensitive } from "../sync/config";
import { loadState, removeState, SyncStateDamagedError } from "../sync/state";
import { runCycle, requireRoot, describeHeldBack } from "../sync/engine";
import { cycleStatus, exitCodeForStatuses, perFileResults, type RunStatus } from "../sync/outcome";
import { makeSyncReporter } from "../sync/progress";
import { describeSkippedSensitive } from "../sync/sensitive-sync";
import { watchPair } from "../sync/watch";
import { backgroundWatcher, claimPidFile, daemonPaths, daemonPid, pidRecord, processIdentity, stopBackgroundWatcher, type BackgroundWatcher } from "../sync/background";
import type { Diverged } from "../sync/reconcile";
import { describeNewlyIgnored } from "../sync/ignored-records";
import { describeLockedFolders } from "../sync/locked-folders";
import { describeLocalEdits } from "../sync/local-edits";
import type { SyncPair, SyncMode, ConflictStrategy, SyncAction } from "../sync/types";

export { daemonPid, processIdentity };

/** Holds the pid of the `--daemon` command that started a watcher and waits for it to be up. */
const STARTER_ENV = "DOSYA_SYNC_STARTER";

/** The file in which a watcher tells that command that it is up: one per start, so two never mix. */
const readyFile = (starter: string) => join(syncDir(), `watch.${starter}.ready`);

/** How long `--daemon` waits for that file. It is normally there within a second. */
const START_WAIT_MS = 10_000;

/**
 * Tell the `--daemon` command with this pid that its watcher is up. It takes
 * the file away once it has read it. A command that is gone gets none, and
 * where one ends without looking, the file goes after a minute or with us.
 */
function reportUp(starter: string): void {
    const file = readyFile(starter);
    const drop = () => {
        try { if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file, { force: true }); } catch { /* it was read */ }
    };
    try {
        process.kill(Number(starter), 0); // throws when that command is gone
        onInterrupt(drop);
        writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" });
        setTimeout(drop, 60_000);
    } catch { /* the command that waits says that we are still starting */ }
}

interface WatcherEnd { code: number | null; error?: string }

/**
 * Wait until a watcher that was just started is up or has ended, whichever
 * comes first. "starting" means that neither happened within `waitMs`.
 */
export async function waitForWatcher(
    ended: Promise<WatcherEnd>, isUp: () => boolean, waitMs: number,
): Promise<"up" | "starting" | WatcherEnd> {
    const deadline = performance.now() + waitMs;
    while (performance.now() < deadline) {
        const end = await Promise.race([ended, Bun.sleep(25)]);
        if (end) return end;
        if (isUp()) return "up";
    }
    return "starting";
}

/**
 * Name the folders that are not there. A watch in the foreground goes on
 * without them, so this one does too: a disk can be plugged in later.
 */
async function warnMissingFolders(pairs: SyncPair[]): Promise<void> {
    await Promise.all(pairs.map(async p => {
        // A network share that hangs must not hold up the start. Its check goes
        // on waiting, which is why startDaemon ends the process itself.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<"no answer">(done => { timer = setTimeout(done, 2000, "no answer"); });
        try {
            if (await Promise.race([requireRoot(p.local), limit]) === "no answer") {
                warn(`[${p.id}] the local folder ${p.local} did not answer within 2 seconds (a share that cannot be reached?). This pair syncs once it does.`);
            }
        } catch (err) {
            warn(`[${p.id}] ${(err as Error).message} This pair syncs once its folder is there.`);
        } finally {
            clearTimeout(timer);
        }
    }));
}

function refuseSecondDaemon(watcher: BackgroundWatcher | null = backgroundWatcher()): void {
    if (watcher?.unsure) fatal(unsureMessage(watcher.pid), EXIT.ERROR);
    if (watcher) fatal("A background sync is already running. Stop it first: dosya sync stop", EXIT.USAGE);
}

/** For a system that does not say what the process with the noted pid is. */
const unsureMessage = (pid: number) =>
    `A background sync was started as process ${pid}. A process with that number is running, but this system does not say whether it is that one, so nothing was stopped or started. `
    + `End process ${pid} yourself if it is the sync. If it is something else, delete ${daemonPaths().pid} and try again.`;

/** The last lines a log got since it was `from` bytes long. Not async: shares that hang can occupy every file thread. */
function lastLines(path: string, from: number): string {
    let fd: number | undefined;
    try {
        fd = openSync(path, "r");
        const size = fstatSync(fd).size;
        const start = Math.max(from, size - 64 * 1024);
        const bytes = Buffer.alloc(Math.max(0, size - start));
        return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, start)).trim().split("\n").slice(-10).join("\n");
    } catch {
        return "";
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** Re-spawn the CLI detached to watch in the background, and end once it is up. */
async function startDaemon(pairArg: string | undefined, flags: Record<string, string>): Promise<never> {
    refuseSecondDaemon();
    // What stops a watch in the foreground stops this one here, on the screen
    // and with that exit code, and not later in a log nobody reads.
    const { pairs } = await watchSetup(pairArg, flags);
    await warnMissingFolders(pairs);

    assertSafeConfigDir(getConfigDir());
    const dir = syncDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { pid: pidPath, log: logPath } = daemonPaths();
    const readyPath = readyFile(String(process.pid));

    // A compiled binary IS the executable; under an interpreter, re-run the script.
    const argv = ["sync", "watch", ...(pairArg ? [pairArg] : [])];
    const spawnArgs = isCompiledBinary() ? argv : [process.argv[1], ...argv];

    // Another start may have come in during the checks above. Until the watcher
    // has a pid, the file names this process.
    let record = pidRecord(process.pid, givenKey(flags));
    refuseSecondDaemon(claimPidFile(record));
    rmSync(readyPath, { force: true }); // left by an earlier process with this pid
    const out = openSync(logPath, "a");
    const logStart = fstatSync(out).size;
    const child = spawn(process.execPath, spawnArgs, {
        detached: true,
        stdio: ["ignore", out, out],
        env: { ...process.env, ...(flags.key ? { DOSYA_API_KEY: flags.key } : {}), [STARTER_ENV]: String(process.pid) },
    });
    closeSync(out);
    const ended = new Promise<WatcherEnd>(done => {
        child.once("exit", code => done({ code }));
        child.once("error", err => done({ code: null, error: err.message }));
    });
    // Ctrl+C while we wait, or an error in here, takes the start back: the
    // watcher ends, and only what this start made goes.
    const release = onInterrupt(() => {
        child.kill();
        Bun.sleepSync(300);
        child.kill("SIGKILL"); // it does not hear the first one while a share keeps it waiting
        rmSync(readyPath, { force: true });
        if (readFileSync(pidPath, "utf8") !== record) return; // that of another start
        rmSync(pidPath, { force: true });
        if (logStart === 0) rmSync(logPath, { force: true });
    });
    if (child.pid) {
        // Recorded with the process's identity, so a later `sync stop` never
        // signals another process that inherited the pid (see daemonPid).
        const next = `${pidPath}.${process.pid}.new`;
        const started = pidRecord(child.pid, givenKey(flags));
        writeFileSync(next, started, { mode: 0o600 });
        renameSync(next, pidPath); // never half written for another start that looks
        record = started;
    }

    const isUp = () => {
        try { return readFileSync(readyPath, "utf8") === String(child.pid); } catch { return false; }
    };
    const outcome = await waitForWatcher(ended, isUp, START_WAIT_MS);
    release();
    try { rmSync(readyPath, { force: true }); } catch { /* the watcher takes it away */ }
    child.unref();

    if (typeof outcome === "object") {
        if (!backgroundWatcher()) rmSync(pidPath, { force: true });
        const said = outcome.error ?? lastLines(logPath, logStart);
        fatal(
            `The background sync ended while it was starting, so nothing is watched.${said ? ` It said:\n${said}\n` : " "}Log: ${logPath}`,
            outcome.code || EXIT.ERROR,
        );
    }
    if (outcome === "starting") {
        warn(`The background sync (pid ${child.pid}) is still starting. Check it with: dosya sync status. Logs: ${logPath}`);
    } else {
        log(`Watching in the background (pid ${child.pid}). Logs: ${logPath}`);
    }
    log("Stop it with: dosya sync stop");
    process.exit(EXIT.OK); // a folder that never answers would keep this process waiting
}

async function stopDaemon(flags: Record<string, string>): Promise<void> {
    const { pid: pidPath } = daemonPaths();
    const watcher = backgroundWatcher();
    if (watcher?.unsure) fatal(unsureMessage(watcher.pid), EXIT.ERROR);
    if (!watcher) {
        // A stale pid file (the watcher is gone, or its pid now belongs to
        // another process) is removed, and nothing is signalled.
        try { unlinkSync(pidPath); } catch { /* nothing to clean up */ }
        if (flags.json !== undefined) printJson({ ok: true, running: false });
        else log("No background sync is running.");
        return;
    }
    if (!await stopBackgroundWatcher(watcher)) fatal(`Could not stop the background sync (pid ${watcher.pid}). It is still running.`, EXIT.ERROR);
    if (flags.json !== undefined) printJson({ ok: true, stopped: watcher.pid });
    else log(`Stopped background sync (pid ${watcher.pid}).`);
}


const HELP = `Sync a local folder with a dosya.dev workspace folder (bidirectional).

Usage:
  dosya sync add <local-dir> <ws_id:remote/path> [flags]   Create a sync pair
  dosya sync list                                          List sync pairs
  dosya sync status [pair-id]                              Show pair status
  dosya sync run [pair-id] [--dry-run] [--allow-deletes]   Sync once
  dosya sync watch [pair-id] [--daemon]                    Sync continuously (--daemon = background)
  dosya sync stop                                          Stop the background watcher
  dosya sync allow-sensitive <pair-id> [on|off]            Let a pair write sensitive paths
  dosya sync reset <pair-id>                               Forget what a pair has synced (after a damaged state)
  dosya sync remove <pair-id> [--force]                    Remove a pair

Add flags:
  --mode <m>          two-way (default), push, push-safe, pull, pull-safe
  --conflict <c>      last-write-wins (default), keep-both
  --exclude <glob>    Ignore matching paths (repeatable). 'build' matches at
                      any depth, '/build' only at the top, 'build/' folders
                      only. '!keep.log' makes an exception from the patterns
                      before it, but not from inside an ignored folder.
  --one-file-system   Stay on the root's filesystem - skip mounts and pseudo-fs
                      (/proc, /sys, /dev, other disks). Use for whole-disk backups.
  --allow-sensitive   Also write paths from the server that can run code or
                      grant access on this computer (.ssh/, .git/, .vscode/,
                      .config/, the plugins of a notes vault, shell, editor
                      and tool rc files, autostart folders). Refused by
                      default: sync reports such a path once, and from then on
                      lists it as skipped. Files that are here already keep
                      their content. They still move along with their folder,
                      and are deleted here when they are deleted on the
                      server. A local change to them uploads when it is newer
                      than the version on the server; a file that was never in
                      sync on this computer does not replace a refused
                      version. Use it only when everyone who can write to the
                      remote folder is trusted with this computer.
                      For a pair that already exists:
                        dosya sync allow-sensitive <pair-id>        turn it on
                        dosya sync allow-sensitive <pair-id> off    turn it off
                      Turning it on pulls the files refused so far on the next
                      run. 'sync list' and 'sync status' show the setting.

Run flags:
  --dry-run           Show the plan without changing anything
  --json              One object per pair: status (ok, partial, failed), counts,
                      failures, and "files" with each action's own outcome
  --allow-deletes     Apply deletions the safety check held back. When a run
                      would delete more than half of the tracked files, or
                      every tracked file is gone from one side, those
                      deletions are held and reported instead; they stay
                      pending until you confirm them with this flag or bring
                      the files back.

Exit codes for run:
  0 everything done   1 nothing could be done   6 partial: some files failed
  or deletions are held back (run again, or see --json)

Backups: use --mode push-safe. It uploads new and changed files and never
deletes anything on dosya. Check the result with 'dosya verify'.

A .dosyaignore file at the sync root (one glob per line) is also honoured.
The CLI's own settings folder (~/.dosya) holds your API key and is never synced.
With --conflict keep-both, a conflicting local file is preserved as
"<name> (conflicted copy).<ext>" and both sides are kept.

Modes:
  two-way     Mirror both directions
  push        Upload local changes; mirror local deletions to the cloud
  push-safe   Upload only; never delete on the cloud
  pull        Download cloud changes; mirror cloud deletions locally
  pull-safe   Download only; never delete locally

Examples:
  dosya sync add ~/Documents ws_abc123:Docs
  dosya sync add ./photos ws_abc123:Photos --mode push-safe --exclude '*.tmp'
  dosya sync run --dry-run
  dosya sync watch`;

export function syncHelp(): void {
    console.log(HELP);
}

function describeAction(a: SyncAction): string {
    if (a.kind === "move-local") return `${a.fromPath} -> ${a.toPath}`;
    if (a.kind === "delete-remote" || a.kind === "conflict") return a.relPath;
    if (a.kind === "delete-local") return a.localPath;
    return a.relPath;
}

async function syncAdd(rest: string[], flags: Record<string, string>, multi: Record<string, string[]>): Promise<void> {
    const localArg = rest[0];
    const remoteRef = rest[1];
    if (!localArg || !remoteRef) {
        fatal("Usage: dosya sync add <local-dir> <ws_id:remote/path>", EXIT.USAGE);
    }

    const local = resolvePath(localArg);
    const st = statSync(local, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) {
        fatal(`Not a directory: ${localArg}`, EXIT.USAGE);
    }
    if (configDirWithin(local) === "") {
        fatal(`${local} is where dosya keeps its own settings. They hold your API key, so this folder is never synced.`, EXIT.USAGE);
    }

    const mode = (flags.mode ?? "two-way") as SyncMode;
    if (!MODES.includes(mode)) fatal(`Invalid --mode: "${flags.mode}". One of: ${MODES.join(", ")}.`, EXIT.USAGE);
    const conflict = (flags.conflict ?? "last-write-wins") as ConflictStrategy;
    if (!CONFLICTS.includes(conflict)) fatal(`Invalid --conflict: "${flags.conflict}". One of: ${CONFLICTS.join(", ")}.`, EXIT.USAGE);
    const excludes = multi.exclude ?? (flags.exclude !== undefined ? [flags.exclude] : []);
    if (excludes.some(e => e.trim() === "")) {
        fatal("--exclude is empty, so no pair was added: the files it was to leave out would be synced. In a script, check that the variable is set.", EXIT.USAGE);
    }

    // The pair is saved in the config dir: say so now if that cannot be.
    assertSafeConfigDir(getConfigDir());
    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    try {
        const resolved = await new Resolver(client).resolve(remoteRef, {
            workspace: flags.workspace,
            defaultWorkspace: config?.default_workspace,
            expect: "folder",
        });

        // A bare folder id does not say which workspace it is in. Saved with the
        // one in use, such a pair found nothing to pull and said so with success.
        const workspaceId = await workspaceOf(client, resolved);
        if (flags.workspace !== undefined && workspaceId !== resolved.workspaceId) {
            fatal(`The folder ${resolved.id} is in workspace ${workspaceId}, not in ${flags.workspace}. No pair was added.`, EXIT.USAGE);
        }

        const id = pairId(local, `${workspaceId}:${resolved.id}`);
        const cfg = loadSyncConfig();
        if (cfg.pairs.some(p => p.id === id)) {
            fatal("A sync pair for this local folder and remote already exists.", EXIT.USAGE);
        }

        const pair: SyncPair = {
            id,
            local,
            remoteWorkspaceId: workspaceId,
            remoteFolderId: resolved.id || null,
            syncMode: mode,
            conflictStrategy: conflict,
            excludes,
            pollIntervalMs: 15000,
            ...(flags["one-file-system"] !== undefined ? { oneFileSystem: true } : {}),
            ...(flags["allow-sensitive"] !== undefined ? { allowSensitive: true } : {}),
        };
        // A pair that is new has synced nothing yet. A record left by a pair of
        // the same two folders that was removed (a watch still running then wrote
        // it again) would turn every file moved away since into a deletion.
        removeState(id);
        cfg.pairs.push(pair);
        saveSyncConfig(cfg);

        if (flags.json !== undefined) printJson(pair);
        else {
            log(`Added sync pair ${id}: ${local} <-> ${remoteRef} (${mode})`);
            // Two-way is the default, and it is the mode that deletes on both
            // sides. Someone setting up a backup rarely wants that.
            if (flags.mode === undefined) {
                warn("this pair mirrors deletions both ways. For a backup, use --mode push-safe: it uploads and never deletes on dosya. "
                    + `Change it with: dosya sync remove ${id} && dosya sync add ${localArg} ${remoteRef} --mode push-safe`);
            }
        }
    } catch (err) {
        fatalError(err);
    }
}

function syncList(flags: Record<string, string>): void {
    const cfg = loadSyncConfig();
    // allowSensitive is always present in --json, also for pairs stored
    // before the setting existed, so a script never has to treat "absent".
    if (flags.json !== undefined) { printJson({ ...cfg, pairs: cfg.pairs.map(p => ({ ...p, allowSensitive: p.allowSensitive === true })) }); return; }
    if (cfg.pairs.length === 0) {
        log("No sync pairs. Add one: dosya sync add <local-dir> <ws_id:remote/path>");
        return;
    }
    printTable(
        ["ID", "LOCAL", "MODE", "SENSITIVE", "REMOTE"],
        cfg.pairs.map(p => [p.id, p.local, p.syncMode, p.allowSensitive === true ? "allowed" : "refused", `${p.remoteWorkspaceId}:${p.remoteFolderId ?? ""}`]),
    );
}

function syncStatus(rest: string[], flags: Record<string, string>): void {
    const cfg = loadSyncConfig();
    const pairs = rest[0] ? cfg.pairs.filter(p => p.id === rest[0]) : cfg.pairs;
    if (pairs.length === 0) {
        fatal(rest[0] ? `No such pair: ${rest[0]}` : "No sync pairs configured.", EXIT.USAGE);
    }
    const rows = pairs.map(p => {
        let s;
        try {
            s = loadState(p.id);
        } catch (err) {
            // A damaged state is shown, not fatal: status is how the user
            // finds out which pair needs 'dosya sync reset'.
            if (!(err instanceof SyncStateDamagedError)) throw err;
            return {
                id: p.id, local: p.local, mode: p.syncMode, allowSensitive: p.allowSensitive === true,
                sensitiveRefused: [] as string[], tracked: 0, lastSync: null as string | null, stateDamaged: true,
            };
        }
        return {
            id: p.id, local: p.local, mode: p.syncMode,
            allowSensitive: p.allowSensitive === true,
            // Writes from the server currently refused as sensitive.
            sensitiveRefused: Object.values(s.sensitiveRefusals ?? {}).filter(r => !r.settled).map(r => r.path).sort(),
            tracked: Object.keys(s.files).length,
            lastSync: s.lastFullSyncAt ? new Date(s.lastFullSyncAt * 1000).toISOString() : null,
            stateDamaged: false,
        };
    });
    const bgPid = daemonPid();
    if (flags.json !== undefined) {
        printJson({ pairs: rows, background: { running: bgPid !== null, pid: bgPid } });
        return;
    }
    log(bgPid ? `Background sync: running (pid ${bgPid})` : "Background sync: not running");
    printTable(
        ["ID", "LOCAL", "MODE", "SENSITIVE", "TRACKED", "LAST SYNC"],
        rows.map(r => [
            r.id, r.local, r.mode,
            r.allowSensitive ? "allowed" : r.sensitiveRefused.length > 0 ? `refused (${r.sensitiveRefused.length} skipped)` : "refused",
            r.stateDamaged ? "damaged: run 'dosya sync reset'" : String(r.tracked), r.lastSync ?? "never",
        ]),
    );
}

/** One line per local folder the scan could not read, or null. */
function describeUnreadable(paths: string[]): string | null {
    if (paths.length === 0) return null;
    const shown = paths.slice(0, 5).map(p => p === "" ? "." : p).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "");
    return `could not read ${paths.length} local path${paths.length === 1 ? "" : "s"}: ${shown}. `
        + `Files there were not synced, and nothing on dosya was deleted because of them.`;
}

const SKIPPED_TEXT: Record<string, string> = {
    "too-deep": "folder nested too deep",
    "too-large": "file over 100 GB",
    "in-icloud": "only in iCloud, open it to put it on this disk",
};

/** One line for local paths the scan left out (too deep, too large), or null. */
function describeSkippedLocal(items: { path: string; reason: string }[]): string | null {
    if (items.length === 0) return null;
    const shown = items.slice(0, 5).map(s => `${s.path} (${SKIPPED_TEXT[s.reason] ?? s.reason})`).join(", ")
        + (items.length > 5 ? ` (+${items.length - 5} more)` : "");
    return `skipped ${items.length} local path${items.length === 1 ? "" : "s"}: ${shown}. `
        + `Files there were not synced, and nothing on dosya was deleted because of them.`;
}

/** One line for push-mode files whose server copy changed and was not downloaded, one for new files under an old name. */
function describeDiverged(all: Diverged[], mode: SyncMode): string[] {
    const list = (items: Diverged[]) => items.slice(0, 5).map(d => d.relPath).join(", ") + (items.length > 5 ? ` (+${items.length - 5} more)` : "");
    const paths = all.filter(d => !d.underOldName);
    const newOnes = all.filter(d => d.underOldName);
    const shown = list(paths);
    const lines: string[] = [];
    if (newOnes.length > 0) {
        lines.push(`${newOnes.length} new file${newOnes.length === 1 ? " on dosya has" : "s on dosya have"} the old name of a file that was renamed there: ${list(newOnes)}. `
            + `${mode} never downloads, so ${newOnes.length === 1 ? "it is" : "they are"} not here. `
            + `Your own file${newOnes.length === 1 ? " of this name stays" : "s of these names stay"} in sync under the new name${newOnes.length === 1 ? "" : "s"} on dosya.`);
    }
    if (paths.length > 0) lines.push(`${paths.length} file${paths.length === 1 ? "" : "s"} changed on dosya and differ from this computer: ${shown}. `
        + `${mode} never downloads, so they stay different until the local file changes and uploads again `
        + `(the server's version is then kept in the file's history).`);
    return lines;
}

async function syncRun(rest: string[], flags: Record<string, string>): Promise<void> {
    const json = flags.json !== undefined;
    let apiKey: string, apiBase: string;
    try {
        ({ apiKey, apiBase } = await requireAuth(flags.key));
    } catch (err) {
        // fatalError prints the {ok:false} object itself under --json.
        return fatalError(err);
    }
    const client = createClient(apiBase, apiKey);

    const cfg = loadSyncConfig();
    const pairs = rest[0] ? cfg.pairs.filter(p => p.id === rest[0]) : cfg.pairs;
    if (pairs.length === 0) {
        const msg = rest[0] ? `No such pair: ${rest[0]}` : "No sync pairs configured. Add one with: dosya sync add";
        fatal(msg, EXIT.USAGE);
    }
    const dryRun = flags["dry-run"] !== undefined;

    const statuses: RunStatus[] = [];
    const summary: unknown[] = [];
    // Exit codes of pairs that could not run at all (listing refused, auth,
    // network, a missing folder). One such pair no longer stops the others.
    const errorCodes: number[] = [];
    for (const p of pairs) {
        // Live progress only for an interactive, human (non-JSON, non-dry) run.
        const reporter = !dryRun && !json ? makeSyncReporter(p.id) : undefined;
        let res;
        try {
            // An explicit run re-attempts what an earlier cycle was refused
            // with a 403; the watcher never does (see sync/permanent.ts).
            res = await runCycle(client, p, dryRun, reporter, {
                retryPermanent: true,
                allowMassDelete: flags["allow-deletes"] !== undefined,
            });
        } catch (err) {
            progressEnd();
            const message = err instanceof Error ? err.message : String(err);
            errorCodes.push(exitCodeFor(err));
            if (!dryRun) statuses.push("failed");
            if (!json) console.error(`[${p.id}] error: ${message}`);
            summary.push({
                pair: p.id, status: "failed", error: message,
                ...(err instanceof SyncStateDamagedError ? { state_damaged: true, ...(err.backupPath ? { state_backup: err.backupPath } : {}) } : {}),
                applied: 0, conflicts: 0, failures: [], files: [],
            });
            continue;
        }
        progressEnd(); // close the in-place line before printing the summary
        // Held deletions are pending work, not a clean no-op: say so.
        const held = describeHeldBack(res.heldBack, p.id);
        if (held && !json) console.error(`[${p.id}] ${held}`);
        const heldJson = res.heldBack.count > 0
            ? { held_back: { count: res.heldBack.count, reason: res.heldBack.reason, paths: res.heldBack.actions.map(a => a.relPath) } }
            : {};
        // Sensitive paths this pair does not write from the server: listed
        // on every run, counted as a failure only the first time.
        const skippedNote = describeSkippedSensitive(res.skippedSensitive, p.id);
        if (skippedNote && !json) console.error(`[${p.id}] ${skippedNote}`);
        const skippedJson = res.skippedSensitive.length > 0
            ? { skipped_sensitive: res.skippedSensitive.map(s => ({ path: s.path, reason: s.reason, ...(s.uploadInstead ? { local_change_uploaded: true } : {}), ...(s.uploadHeld || s.localEdit ? { local_change_held: true } : {}), ...(s.blocks ? { blocks_download: s.blocks } : {}) })) }
            : {};
        const unreadableNote = describeUnreadable(res.unreadable);
        if (unreadableNote && !json) console.error(`[${p.id}] ${unreadableNote}`);
        const skippedLocalNote = describeSkippedLocal(res.skippedLocal);
        if (skippedLocalNote && !json) console.error(`[${p.id}] ${skippedLocalNote}`);
        const ignoredNote = describeNewlyIgnored(res.newlyIgnored);
        if (ignoredNote && !json) console.error(`[${p.id}] ${ignoredNote}`);
        const lockedNote = describeLockedFolders(res.locked);
        if (lockedNote && !json) console.error(`[${p.id}] ${lockedNote}`);
        const editsNote = describeLocalEdits(res.localEdits);
        if (editsNote && !json) console.error(`[${p.id}] ${editsNote}`);
        const settingsNote = describeSettingsOnDosya(res.settingsOnDosya);
        if (settingsNote && !json) console.error(`[${p.id}] ${settingsNote}`);
        if (!json) for (const note of describeDiverged(res.diverged, p.syncMode)) console.error(`[${p.id}] ${note}`);
        const extraJson = {
            ...(res.unreadable.length > 0 ? { unreadable_local: res.unreadable } : {}),
            ...(res.skippedLocal.length > 0 ? { skipped_local: res.skippedLocal } : {}),
            ...(res.newlyIgnored.length > 0 ? { newly_ignored: res.newlyIgnored } : {}),
            ...(res.locked.folders.length > 0 ? { locked_folders: res.locked.folders, ...(res.locked.waiting > 0 ? { waiting_in_locked_folders: res.locked.waiting } : {}) } : {}),
            ...(res.localEdits.paths.length > 0 ? { local_changed_not_uploaded: res.localEdits.paths } : {}),
            ...(res.settingsOnDosya.length > 0 ? { settings_on_dosya: res.settingsOnDosya } : {}),
            ...(res.diverged.length > 0 ? { remote_changed_not_downloaded: res.diverged.map(d => d.relPath) } : {}),
        };
        if (dryRun) {
            if (!json) {
                log(`[${p.id}] plan: ${res.plan.length} action(s)`);
                for (const a of res.plan) log(`  ${a.kind}  ${describeAction(a)}`);
                for (const a of res.heldBack.actions) log(`  held back: ${a.kind}  ${describeAction(a)}`);
                for (const f of res.failures) console.error(`  not synced: ${f.action}: ${f.error}`);
            }
            summary.push({ pair: p.id, plan: res.plan, ...(res.failures.length > 0 ? { not_synced: res.failures } : {}), ...heldJson, ...skippedJson, ...extraJson });
        } else {
            const status = cycleStatus(res);
            statuses.push(status);
            if (!json) {
                log(`[${p.id}] applied ${res.applied}, ${res.conflicts} conflict(s), ${res.failures.length} failure(s)`);
                for (const f of res.failures) console.error(`  ${f.pending ? "not synced" : "failed"}: ${f.action}: ${f.error}`);
            }
            summary.push({
                pair: p.id, status, applied: res.applied, conflicts: res.conflicts, failures: res.failures,
                // Every planned action with its own outcome, so a script
                // can tell exactly which files are safe on the server.
                files: perFileResults(res.plan, res.failures),
                ...heldJson,
                ...skippedJson,
                ...extraJson,
            });
        }
    }

    if (json) printJson(summary);
    // The worst pair decides, as before; a pair that could not run at all
    // counts as failed. When no pair ran, the error's own code is kept (auth
    // 3, network 4, forbidden 5), so scripts can still tell those apart.
    let code = exitCodeForStatuses(statuses);
    if (errorCodes.length === pairs.length) code = errorCodes[0];
    else if (errorCodes.length > 0 && code === EXIT.OK) code = EXIT.ERROR; // a dry run with a failed pair
    if (code !== EXIT.OK) process.exit(code);
}

/** The key came with the command (--key or DOSYA_API_KEY), so the stored one is not used. */
const givenKey = (flags: Record<string, string>): boolean => Boolean(flags.key || process.env.DOSYA_API_KEY);

/** The key and the pairs a watch runs with. Exits when there is nothing to watch with, or nothing to watch. */
async function watchSetup(pairArg: string | undefined, flags: Record<string, string>): Promise<{ client: DosyaClient; pairs: SyncPair[] }> {
    const { apiKey, apiBase } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const cfg = loadSyncConfig();
    const pairs = pairArg ? cfg.pairs.filter(p => p.id === pairArg) : cfg.pairs;
    if (pairs.length === 0) {
        fatal(pairArg ? `No such pair: ${pairArg}` : "No sync pairs configured. Add one with: dosya sync add", EXIT.USAGE);
    }
    return { client, pairs };
}

async function syncWatch(rest: string[], flags: Record<string, string>): Promise<void> {
    if (flags.daemon !== undefined) return startDaemon(rest[0], flags);

    const { client, pairs } = await watchSetup(rest[0], flags);
    const watching = Promise.all(pairs.map(p => watchPair(client, p, !givenKey(flags))));
    const starter = process.env[STARTER_ENV];
    // The first sync has begun and can take hours; from here on errors are
    // logged and tried again, so this is the moment to call it started.
    if (starter && /^\d+$/.test(starter)) reportUp(starter);
    await watching;
    process.exit(EXIT.AUTH); // it only ends by itself when its key was logged out
}

/**
 * `dosya sync allow-sensitive <pair-id> [on|off]`: switch an existing pair's
 * allow-sensitive setting. Local only - no API call, no credentials needed.
 * The recorded refusals are left in the state file: the engine ignores and
 * drops them for a pair that allows sensitive paths, so the next cycle pulls
 * what was refused, and turning the setting off again starts from a clean
 * slate (anything still refused is reported once more).
 */
function syncAllowSensitive(rest: string[], flags: Record<string, string>): void {
    const id = rest[0];
    const word = (rest[1] ?? "on").toLowerCase();
    if (!id || (word !== "on" && word !== "off") || rest.length > 2) {
        fatal("Usage: dosya sync allow-sensitive <pair-id> [on|off]", EXIT.USAGE);
    }
    const allow = word === "on";

    const cfg = loadSyncConfig();
    const before = cfg.pairs.find(p => p.id === id)?.allowSensitive === true;
    const pair = setPairAllowSensitive(cfg, id, allow);
    if (!pair) fatal(`No such pair: ${id}. List pairs with: dosya sync list`, EXIT.USAGE);
    if (before !== allow) saveSyncConfig(cfg);

    if (flags.json !== undefined) {
        printJson({ ok: true, pair: pair.id, allowSensitive: allow, changed: before !== allow });
        return;
    }
    if (before === allow) {
        log(`Pair ${pair.id} already ${allow ? "allows" : "refuses"} sensitive paths from the server.`);
    } else if (allow) {
        log(`Pair ${pair.id} now writes sensitive paths from the server (.ssh/, .vscode/, .config/, shell and tool rc files, ...).`);
        log("Files refused so far are pulled on the next run. A running 'sync watch' picks this up by itself.");
        if (pair.conflictStrategy === "last-write-wins") log("Where the server has the newer version, it replaces an edit here that was not uploaded.");
        warn("anyone who can write to the remote folder can now place files that run code on this computer. "
            + `Turn it off with: dosya sync allow-sensitive ${pair.id} off`);
    } else {
        log(`Pair ${pair.id} no longer writes sensitive paths from the server. Files already here stay, and newer local changes to them still upload.`);
        log("A running 'sync watch' picks this up by itself.");
    }
}

/**
 * `dosya sync reset <pair-id>`: forget what the pair has synced, so the next
 * run compares both sides from scratch. That run deletes nothing: with no
 * record of an earlier sync, a file on one side only is copied to the other,
 * and files on both sides are matched or kept as conflicts. The way back for
 * a pair whose state was found damaged, which refuses to run until then.
 */
function syncReset(rest: string[], flags: Record<string, string>): void {
    const id = rest[0];
    if (!id) fatal("Usage: dosya sync reset <pair-id>", EXIT.USAGE);
    const cfg = loadSyncConfig();
    if (!cfg.pairs.some(p => p.id === id)) fatal(`No such pair: ${id}. List pairs with: dosya sync list`, EXIT.USAGE);
    removeState(id);
    if (flags.json !== undefined) printJson({ ok: true, reset: id });
    else {
        log(`Reset ${id}. The next run compares both sides from scratch and deletes nothing; `
            + "files deleted on one side since the last sync come back from the other.");
    }
}

async function syncRemove(rest: string[], flags: Record<string, string>): Promise<void> {
    const id = rest[0];
    if (!id) fatal("Usage: dosya sync remove <pair-id>", EXIT.USAGE);

    if (!loadSyncConfig().pairs.some(p => p.id === id)) fatal(`No such pair: ${id}`, EXIT.USAGE);

    const ok = await confirm(`Remove sync pair ${id}? Files are left in place.`, { force: flags.force !== undefined });
    if (ok === null) fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
    if (!ok) { log("Cancelled."); return; }

    // Read again: pairs added while the question was open stay in the list.
    const cfg = loadSyncConfig();
    cfg.pairs = cfg.pairs.filter(p => p.id !== id);
    saveSyncConfig(cfg);
    removeState(id);
    if (flags.json !== undefined) { printJson({ ok: true, removed: id }); return; }
    log(`Removed ${id}`);
    const watcher = backgroundWatcher();
    if (watcher) log(`The background sync (pid ${watcher.pid}) stops syncing it within about 15 seconds.`);
}

export async function sync(args: string[], flags: Record<string, string>, multi: Record<string, string[]> = {}): Promise<void> {
    const sub = args[0];
    if (flags.help !== undefined || sub === undefined) {
        syncHelp();
        if (sub === undefined && flags.help === undefined) process.exit(EXIT.USAGE);
        return;
    }

    const rest = args.slice(1);
    switch (sub) {
        case "add": return syncAdd(rest, flags, multi);
        case "list": return syncList(flags);
        case "status": return syncStatus(rest, flags);
        case "run": return syncRun(rest, flags);
        case "watch": return syncWatch(rest, flags);
        case "stop": return stopDaemon(flags);
        case "allow-sensitive": syncAllowSensitive(rest, flags); return;
        case "reset": syncReset(rest, flags); return;
        case "remove": return syncRemove(rest, flags);
        default:
            fatal(`Unknown subcommand: sync ${sub}. Usage: dosya sync add|list|status|run|watch|stop|allow-sensitive|reset|remove`, EXIT.USAGE);
    }
}
