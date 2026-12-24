import { statSync, watch, type FSWatcher } from "fs";
import { join, sep } from "path";
import { CalledOffError, DosyaClient } from "../client";
import { storedKeyIsGone } from "../config";
import { log, debug } from "../output";
import { runCycle, describeHeldBack, type CycleResult } from "./engine";
import { deletionKey } from "./reconcile";
import { describeNewlyIgnored } from "./ignored-records";
import { describeLockedFolders } from "./locked-folders";
import { describeLocalEdits } from "./local-edits";
import { asksForTheSame, describeSettingsOnDosya, pairAsListed, pairExcludes } from "./config";
import type { SyncPair } from "./types";

/** How long a watch waits after a change before it runs. */
export interface WatchWait {
    /** Without another change. */
    quietMs: number;
    /**
     * At the longest, while files keep changing: one that is written all the
     * time must not hold up everything else. Doubles with each such run, up to
     * `mostMs`, because every one of them uploads that file again.
     */
    longestMs: number;
    mostMs: number;
}
const WAIT: WatchWait = { quietMs: 800, longestMs: 5000, mostMs: 60_000 };

/** So many runs in a row may wait for the deletions to settle. Then they are judged as they are. */
const UNSETTLED_RUNS = 12;

/**
 * What a watcher prints about its cycles. Work and failures every time. What
 * only lasts (held deletions, files left alone because a name is taken) once,
 * and again when it changes: a watcher runs a cycle every few seconds.
 */
export function watchReport(pairId: string): (res: CycleResult) => { out: string[]; err: string[] } {
    let lastHeld = "";
    let lastPending = "";
    let lastLocked = "";
    let lastEdits = "";
    let lastSettings = "";
    return res => {
        const failed = res.failures.filter(f => !f.pending);
        const lasting = res.failures.filter(f => f.pending);
        const pendingKey = lasting.map(f => `${f.action}: ${f.error}`).sort().join("\n");
        const pending = pendingKey === lastPending ? [] : lasting;
        lastPending = pendingKey;

        const out = res.applied > 0 || res.conflicts > 0 || failed.length > 0 || pending.length > 0
            ? [`[${pairId}] applied ${res.applied}${res.conflicts ? `, ${res.conflicts} conflict(s)` : ""}`
                + `${failed.length ? `, ${failed.length} failure(s)` : ""}${pending.length ? `, ${pending.length} not synced` : ""}`]
            : [];
        const err = [
            ...failed.map(f => `  failed: ${f.action}: ${f.error}`),
            ...pending.map(f => `  not synced: ${f.action}: ${f.error}`),
        ];
        const held = describeHeldBack(res.heldBack, pairId);
        const heldKey = held ? `${res.heldBack.reason}:${res.heldBack.count}` : "";
        if (held && heldKey !== lastHeld) err.push(`[${pairId}] ${held}`);
        if (res.heldBack.reason !== "still-changing") lastHeld = heldKey;
        const ignored = describeNewlyIgnored(res.newlyIgnored);
        if (ignored) err.push(`[${pairId}] ${ignored}`);
        const locked = describeLockedFolders(res.locked) ?? "";
        if (locked && locked !== lastLocked) err.push(`[${pairId}] ${locked}`);
        lastLocked = locked;
        const edits = res.localEdits.paths.join("\n");
        const editsNote = describeLocalEdits(res.localEdits);
        if (editsNote && edits !== lastEdits) err.push(`[${pairId}] ${editsNote}`);
        lastEdits = edits;
        const settings = describeSettingsOnDosya(res.settingsOnDosya) ?? "";
        if (settings && settings !== lastSettings) err.push(`[${pairId}] ${settings}`);
        lastSettings = settings;
        return { out, err };
    };
}

/** A pattern such as `build/` is only about folders, and Windows reports the folder itself when something in it changes. */
function isFolder(path: string): boolean {
    try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * Continuously sync a pair: run on local fs events (debounced) and on an
 * interval (which also catches remote changes). Coalesces bursts into one
 * cycle. Runs until the process is interrupted, or until the stored key it
 * runs on (`onStoredKey`) is logged out: then it returns.
 *
 * Before each cycle, and during a long one, it looks at the list of pairs. A
 * pair that was removed is not synced any more, and one that was added again
 * goes on with its new settings.
 */
export async function watchPair(client: DosyaClient, pair: SyncPair, onStoredKey: boolean, wait: WatchWait = WAIT): Promise<void> {
    let end = () => {};
    const ended = new Promise<void>(done => { end = done; });
    let over = false;
    let away = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let dirty = false;
    /** When the change came that the timer runs for. */
    let waitingSince = 0;
    let longest = wait.longestMs;
    /** The deletions the last run held back, and how many runs in a row held them because they were not the same yet. */
    let heldBefore = "";
    let unsettled = 0;
    const report = watchReport(pair.id);
    /** What the last run left out. Nothing before the first one has looked. */
    let excluded: (relPath: string, isFolder?: boolean) => boolean = () => false;

    /** Whether the cycle that runs is for a pair or a key that is gone. The files are looked at once a second at most. */
    function calledOff(): () => boolean {
        let at = performance.now();
        let said = false;
        return () => {
            if (said || performance.now() - at < 1000) return said;
            at = performance.now();
            const now = pairAsListed(pair);
            return said = !now || !asksForTheSame(now, pair) || (onStoredKey && storedKeyIsGone());
        };
    }

    function schedule(): void {
        if (over) return;
        const now = performance.now();
        if (timer) clearTimeout(timer);
        else waitingSince = now;
        const left = Math.max(0, waitingSince + longest - now);
        const busy = left < wait.quietMs;
        timer = setTimeout(() => { timer = null; void runOnce(busy); }, Math.min(wait.quietMs, left));
    }

    /** `busy`: the folder did not get quiet, so what is missing now may be a part of what is being deleted. */
    async function runOnce(busy = false): Promise<void> {
        if (running) { dirty = true; return; }
        if (onStoredKey && storedKeyIsGone()) {
            over = true;
            log(`[${pair.id}] Logged out, so this pair is not synced any more.`);
            return end();
        }
        const now = pairAsListed(pair);
        if (!now) {
            // Only paused: `sync remove` and then `sync add` is how a pair gets another mode.
            if (!away) log(`[${pair.id}] This pair was removed, so it is not synced any more.`);
            away = true;
            return;
        }
        if (away || !asksForTheSame(now, pair)) log(`[${pair.id}] This pair was added again (${now.syncMode}).`);
        away = false;
        pair = now;
        running = true;
        try {
            longest = busy ? Math.min(longest * 2, wait.mostMs) : wait.longestMs;
            const res = await runCycle(client, pair, false, undefined, {
                over: calledOff(),
                ...(busy && unsettled < UNSETTLED_RUNS ? { deletionsBefore: heldBefore } : {}),
            });
            heldBefore = deletionKey(res.heldBack.actions);
            unsettled = res.heldBack.reason === "still-changing" ? unsettled + 1 : 0;
            if (unsettled > 0) dirty = true; // look again, also when nothing changes any more
            const { out, err } = report(res);
            for (const line of out) log(line);
            for (const line of err) console.error(line);
            // After the run, so the folder has answered. While the ignore file
            // cannot be read the rules stay as they were.
            try { excluded = pairExcludes(pair); } catch { /* the next run says why */ }
        } catch (err) {
            if (err instanceof CalledOffError) dirty = true; // the next look says what happened
            else console.error(`[${pair.id}] sync error: ${(err as Error).message}`);
        } finally {
            running = false;
            if (dirty) { dirty = false; schedule(); }
        }
    }

    // Initial reconcile.
    await runOnce();
    if (over) return;

    // Local watcher - recursive isn't reliable on all Linux kernels, so the
    // interval poll below covers correctness there at some latency cost.
    let watcher: FSWatcher | null = null;
    try {
        // What is left out starts no run, and holds none up: a build that writes
        // into an ignored folder all the time, or our own records when the
        // config folder lies in the synced one.
        watcher = watch(pair.local, { recursive: true }, (_event, name) => {
            const path = typeof name === "string" ? name.split(sep).join("/") : null;
            if (path === null || path === ".dosyaignore" || !excluded(path, isFolder(join(pair.local, path)))) schedule();
        });
    } catch (err) {
        debug(`recursive watch unavailable (${(err as Error).message}); relying on interval poll`);
    }

    const interval = setInterval(schedule, Math.max(5000, pair.pollIntervalMs));

    log(`Watching ${pair.local} <-> ${pair.remoteWorkspaceId} (${pair.syncMode}). Press Ctrl+C to stop.`);

    // The interval keeps the event loop alive. The process-level SIGINT handler exits cleanly.
    await ended;
    clearInterval(interval);
    if (timer) clearTimeout(timer);
    watcher?.close();
}
