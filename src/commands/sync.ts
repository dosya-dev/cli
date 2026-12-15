import { resolve as resolvePath, join } from "path";
import { statSync, existsSync, mkdirSync, openSync, writeFileSync, readFileSync, unlinkSync } from "fs";
import { spawn, spawnSync } from "child_process";
import { basename } from "path";
import { createClient } from "../client";
import { requireAuth } from "../config";
import { printTable, printJson, fatal, fatalError, log, warn, progressEnd, exitCodeFor, EXIT } from "../output";
import { isCompiledBinary } from "../runtime";
import { confirm } from "../prompt";
import { Resolver } from "../resolver";
import { pairId, loadSyncConfig, saveSyncConfig, syncDir, setPairAllowSensitive } from "../sync/config";
import { loadState, removeState, SyncStateDamagedError } from "../sync/state";
import { runCycle, describeHeldBack } from "../sync/engine";
import { cycleStatus, exitCodeForStatuses, perFileResults, type RunStatus } from "../sync/outcome";
import { makeSyncReporter } from "../sync/progress";
import { describeSkippedSensitive } from "../sync/sensitive-sync";
import { watchPair } from "../sync/watch";
import type { SyncPair, SyncMode, ConflictStrategy, SyncAction } from "../sync/types";

function daemonPaths(): { pid: string; log: string } {
    return { pid: join(syncDir(), "watch.pid"), log: join(syncDir(), "watch.log") };
}

/**
 * Something that tells one process apart from a later one given the same pid:
 * its start time and command line on macOS and Linux (`ps`), its image name on
 * Windows (`tasklist`). Null when the process is gone or cannot be asked.
 */
export function processIdentity(pid: number): string | null {
    try {
        if (process.platform === "win32") {
            const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 5000 });
            const m = /^"([^"]+)","(\d+)"/m.exec(r.stdout ?? "");
            return m && Number(m[2]) === pid ? `image:${m[1].toLowerCase()}` : null;
        }
        const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
        const start = (r.stdout ?? "").trim();
        return r.status === 0 && start ? `start:${start}` : null;
    } catch {
        return null;
    }
}

/** The command line of a running process, or null (not available on Windows). */
function processCommand(pid: number): string | null {
    if (process.platform === "win32") return null;
    try {
        const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
        const cmd = (r.stdout ?? "").trim();
        return r.status === 0 && cmd ? cmd : null;
    } catch {
        return null;
    }
}

/**
 * The pid of the background watcher, if one is running. A pid file outlives
 * its process (a crash, a reboot), and the number is then handed to some
 * other process: `sync stop` used to kill whatever held it. The file records
 * the watcher's identity (see processIdentity) next to its pid, and the pid
 * counts only while the process still has that identity. A file from an
 * older CLI holds a bare pid: that process must at least be running
 * `sync watch`.
 */
export function daemonPid(pidFile: string = daemonPaths().pid): number | null {
    let text: string;
    try { text = readFileSync(pidFile, "utf8").trim(); } catch { return null; }
    let pid: number;
    let identity: string | null = null;
    try {
        const rec = JSON.parse(text) as { pid?: unknown; identity?: unknown };
        pid = typeof rec === "number" ? rec : Number(rec?.pid);
        if (typeof rec === "object" && rec !== null && typeof rec.identity === "string") identity = rec.identity;
    } catch {
        pid = Number(text);
    }
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try { process.kill(pid, 0); } catch { return null; } // gone
    if (identity !== null) return processIdentity(pid) === identity ? pid : null;
    const cmd = processCommand(pid);
    if (cmd !== null) return /\bsync\b/.test(cmd) && /\bwatch\b/.test(cmd) ? pid : null;
    // Windows, legacy file: the image must at least be this CLI's.
    const image = processIdentity(pid);
    return image === `image:${basename(process.execPath).toLowerCase()}` ? pid : null;
}

/** Re-spawn the CLI detached to watch in the background. */
function startDaemon(pairArg: string | undefined, flags: Record<string, string>): void {
    if (daemonPid()) {
        fatal("A background sync is already running. Stop it first: dosya sync stop", EXIT.USAGE);
    }
    const dir = syncDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { pid: pidPath, log: logPath } = daemonPaths();

    // A compiled binary IS the executable; under an interpreter, re-run the script.
    const argv = ["sync", "watch", ...(pairArg ? [pairArg] : [])];
    const spawnArgs = isCompiledBinary() ? argv : [process.argv[1], ...argv];

    const out = openSync(logPath, "a");
    const child = spawn(process.execPath, spawnArgs, {
        detached: true,
        stdio: ["ignore", out, out],
        env: { ...process.env, ...(flags.key ? { DOSYA_API_KEY: flags.key } : {}) },
    });
    if (child.pid) {
        // Recorded with the process's identity, so a later `sync stop` never
        // signals another process that inherited the pid (see daemonPid).
        writeFileSync(pidPath, JSON.stringify({ pid: child.pid, identity: processIdentity(child.pid) }), { mode: 0o600 });
    }
    child.unref();

    log(`Watching in the background (pid ${child.pid}). Logs: ${logPath}`);
    log("Stop it with: dosya sync stop");
}

function stopDaemon(flags: Record<string, string>): void {
    const { pid: pidPath } = daemonPaths();
    const pid = daemonPid();
    if (!pid) {
        // A stale pid file (the watcher is gone, or its pid now belongs to
        // another process) is removed, and nothing is signalled.
        try { unlinkSync(pidPath); } catch { /* nothing to clean up */ }
        if (flags.json !== undefined) printJson({ ok: true, running: false });
        else log("No background sync is running.");
        return;
    }
    try { process.kill(pid); } catch { /* already gone */ }
    try { unlinkSync(pidPath); } catch { /* ignore */ }
    if (flags.json !== undefined) printJson({ ok: true, stopped: pid });
    else log(`Stopped background sync (pid ${pid}).`);
}

const MODES: SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];
const CONFLICTS: ConflictStrategy[] = ["last-write-wins", "keep-both"];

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
  --exclude <glob>    Ignore matching paths (repeatable)
  --one-file-system   Stay on the root's filesystem - skip mounts and pseudo-fs
                      (/proc, /sys, /dev, other disks). Use for whole-disk backups.
  --allow-sensitive   Also write paths from the server that can run code or
                      grant access on this computer (.ssh/, .git/, .vscode/,
                      .config/, shell, editor and tool rc files, autostart
                      folders). Refused by default: sync reports such a file
                      once and then skips it. Local changes to these paths
                      upload either way. Use it only when everyone who can
                      write to the remote folder is trusted with this computer.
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

    const mode = (flags.mode || "two-way") as SyncMode;
    if (!MODES.includes(mode)) fatal(`Invalid --mode: ${flags.mode}. One of: ${MODES.join(", ")}.`, EXIT.USAGE);
    const conflict = (flags.conflict || "last-write-wins") as ConflictStrategy;
    if (!CONFLICTS.includes(conflict)) fatal(`Invalid --conflict: ${flags.conflict}. One of: ${CONFLICTS.join(", ")}.`, EXIT.USAGE);
    const excludes = multi.exclude ?? (flags.exclude ? [flags.exclude] : []);

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    try {
        const resolved = await new Resolver(client).resolve(remoteRef, {
            workspace: flags.workspace,
            defaultWorkspace: config?.default_workspace,
            expect: "folder",
        });

        const id = pairId(local, `${resolved.workspaceId}:${resolved.id}`);
        const cfg = loadSyncConfig();
        if (cfg.pairs.some(p => p.id === id)) {
            fatal("A sync pair for this local folder and remote already exists.", EXIT.USAGE);
        }

        const pair: SyncPair = {
            id,
            local,
            remoteWorkspaceId: resolved.workspaceId,
            remoteFolderId: resolved.id || null,
            syncMode: mode,
            conflictStrategy: conflict,
            excludes,
            pollIntervalMs: 15000,
            ...(flags["one-file-system"] !== undefined ? { oneFileSystem: true } : {}),
            ...(flags["allow-sensitive"] !== undefined ? { allowSensitive: true } : {}),
        };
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
            sensitiveRefused: Object.values(s.sensitiveRefusals ?? {}).map(r => r.path).sort(),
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

/** One line for local paths the scan left out (too deep, too large), or null. */
function describeSkippedLocal(items: { path: string; reason: string }[]): string | null {
    if (items.length === 0) return null;
    const shown = items.slice(0, 5).map(s => `${s.path} (${s.reason === "too-deep" ? "folder nested too deep" : "file over 100 GB"})`).join(", ")
        + (items.length > 5 ? ` (+${items.length - 5} more)` : "");
    return `skipped ${items.length} local path${items.length === 1 ? "" : "s"}: ${shown}. `
        + `Files there were not synced, and nothing on dosya was deleted because of them.`;
}

/** One line for push-mode files whose server copy changed and was not downloaded, or null. */
function describeDiverged(items: { relPath: string }[], mode: SyncMode): string | null {
    if (items.length === 0) return null;
    const paths = items.map(d => d.relPath);
    const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "");
    return `${paths.length} file${paths.length === 1 ? "" : "s"} changed on dosya and differ from this computer: ${shown}. `
        + `${mode} never downloads, so they stay different until the local file changes and uploads again `
        + `(the server's version is then kept in the file's history).`;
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
        const held = describeHeldBack(res.heldBack);
        if (held && !json) console.error(`[${p.id}] ${held}`);
        const heldJson = res.heldBack.count > 0
            ? { held_back: { count: res.heldBack.count, reason: res.heldBack.reason, paths: res.heldBack.actions.map(a => a.relPath) } }
            : {};
        // Sensitive paths this pair does not write from the server: listed
        // on every run, counted as a failure only the first time.
        const skippedNote = describeSkippedSensitive(res.skippedSensitive, p.id);
        if (skippedNote && !json) console.error(`[${p.id}] ${skippedNote}`);
        const skippedJson = res.skippedSensitive.length > 0
            ? { skipped_sensitive: res.skippedSensitive.map(s => ({ path: s.path, reason: s.reason, ...(s.uploadInstead ? { local_change_uploaded: true } : {}) })) }
            : {};
        const unreadableNote = describeUnreadable(res.unreadable);
        if (unreadableNote && !json) console.error(`[${p.id}] ${unreadableNote}`);
        const skippedLocalNote = describeSkippedLocal(res.skippedLocal);
        if (skippedLocalNote && !json) console.error(`[${p.id}] ${skippedLocalNote}`);
        const divergedNote = describeDiverged(res.diverged, p.syncMode);
        if (divergedNote && !json) console.error(`[${p.id}] ${divergedNote}`);
        const extraJson = {
            ...(res.unreadable.length > 0 ? { unreadable_local: res.unreadable } : {}),
            ...(res.skippedLocal.length > 0 ? { skipped_local: res.skippedLocal } : {}),
            ...(res.diverged.length > 0 ? { remote_changed_not_downloaded: res.diverged.map(d => d.relPath) } : {}),
        };
        if (dryRun) {
            if (!json) {
                log(`[${p.id}] plan: ${res.plan.length} action(s)`);
                for (const a of res.plan) log(`  ${a.kind}  ${describeAction(a)}`);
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

async function syncWatch(rest: string[], flags: Record<string, string>): Promise<void> {
    // Background mode: detach and return immediately.
    if (flags.daemon !== undefined) {
        startDaemon(rest[0], flags);
        return;
    }

    const { apiKey, apiBase } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const cfg = loadSyncConfig();
    const pairs = rest[0] ? cfg.pairs.filter(p => p.id === rest[0]) : cfg.pairs;
    if (pairs.length === 0) {
        fatal(rest[0] ? `No such pair: ${rest[0]}` : "No sync pairs configured. Add one with: dosya sync add", EXIT.USAGE);
    }
    await Promise.all(pairs.map(p => watchPair(client, p)));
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
        log("Files refused so far are pulled on the next run. A running 'sync watch' must be restarted to pick this up.");
        warn("anyone who can write to the remote folder can now place files that run code on this computer. "
            + `Turn it off with: dosya sync allow-sensitive ${pair.id} off`);
    } else {
        log(`Pair ${pair.id} no longer writes sensitive paths from the server. Files already here stay, and local changes to them still upload.`);
        log("A running 'sync watch' must be restarted to pick this up.");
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

    const cfg = loadSyncConfig();
    const idx = cfg.pairs.findIndex(p => p.id === id);
    if (idx === -1) fatal(`No such pair: ${id}`, EXIT.USAGE);

    const ok = await confirm(`Remove sync pair ${id}? Files are left in place.`, { force: flags.force !== undefined });
    if (ok === null) fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
    if (!ok) { log("Cancelled."); return; }

    cfg.pairs.splice(idx, 1);
    saveSyncConfig(cfg);
    removeState(id);
    if (flags.json !== undefined) printJson({ ok: true, removed: id });
    else log(`Removed ${id}`);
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
        case "stop": stopDaemon(flags); return;
        case "allow-sensitive": syncAllowSensitive(rest, flags); return;
        case "reset": syncReset(rest, flags); return;
        case "remove": return syncRemove(rest, flags);
        default:
            fatal(`Unknown subcommand: sync ${sub}. Usage: dosya sync add|list|status|run|watch|stop|allow-sensitive|reset|remove`, EXIT.USAGE);
    }
}
