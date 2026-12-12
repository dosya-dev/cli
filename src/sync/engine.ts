import { nowUnix } from "@dosya-dev/shared";
import { DosyaClient } from "../client";
import { pairExcludes } from "./config";
import { loadState, saveState } from "./state";
import { scanLocal, type ScanResult } from "./scan";
import { SyncRemote, buildRemotePaths } from "./remote";
import { reconcilePlan, type HoldReason, type ReconcilePlan } from "./reconcile";
import { applyActions, type SyncFailure, type SyncResults } from "./executor";
import { recordPermanentFailures, suppressPermanentFailures } from "./permanent";
import { gateSensitiveWrites, type SensitiveSkip } from "./sensitive-sync";
import { debug } from "../output";
import type { SyncPair, SyncPairState, SyncFileRecord, RemoteFile, SyncAction, SyncProgressFn, PermanentFailure, SensitiveRefusal } from "./types";

/**
 * Keep the records of deletions the safety valve held back. Neither state
 * builder can rebuild them - a held delete-local has no remote file and a held
 * delete-remote has no local one - and a dropped record turns the survivor
 * into an untracked file that the next run copies back to the side it was
 * deleted from. Carried forward, the same deletion is planned (and held, or
 * applied once confirmed) again. See ReconcilePlan.heldBack.
 */
function carryHeldBack(files: Record<string, SyncFileRecord>, prev: SyncPairState, held: ReconcilePlan["heldBack"]): void {
    for (const a of held) {
        const old = prev.files[a.remoteId];
        if (old && !files[a.remoteId]) files[a.remoteId] = old;
    }
}

/**
 * Put back the previous record (or the absence of one) for files whose write
 * from the server was refused or skipped as sensitive. A state rebuilt from
 * "what both sides look like now" would otherwise record the server's new
 * version as synced over a local file that was never updated, and the next
 * local edit would upload over it as if it had been seen.
 */
function restoreRefused(files: Record<string, SyncFileRecord>, prev: SyncPairState, remoteIds: Iterable<string>): void {
    for (const id of remoteIds) {
        const old = prev.files[id];
        if (old) files[id] = old;
        else delete files[id];
    }
}

/**
 * Rebuild the "last synced" snapshot from the post-cycle local + remote state:
 * every file present on both sides at the same path becomes a record. Anything
 * that failed to transfer is absent from one side and simply retried next cycle.
 */
function buildState(
    pairId: string,
    scan: ScanResult,
    remoteById: Map<string, RemoteFile>,
    permanentFailures: Record<string, PermanentFailure>,
): SyncPairState {
    const files: Record<string, SyncFileRecord> = {};
    const now = nowUnix();
    for (const r of remoteById.values()) {
        const l = scan.entries.get(r.relPath);
        if (l && !l.isDir) {
            files[r.id] = {
                remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
                remoteSize: r.size, remoteUpdatedAt: r.updatedAt, remoteVersion: r.version,
                localPath: r.relPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
            };
        }
    }
    return { pairId, lastFullSyncAt: now, files, folders: {}, permanentFailures };
}

/**
 * Build the next "last synced" state from what this cycle actually DID -
 * initial scan + initial snapshot + per-action results - instead of re-scanning
 * and re-fetching a full snapshot (which doubled the two most expensive
 * operations per cycle, and, being an eventually-consistent read-back, could
 * record a FAILED download as synced and freeze it forever).
 *
 * Rules, per remote file in the initial snapshot:
 * - action failed        → carry the previous record forward, so it retries;
 * - deleted remotely     → drop;
 * - downloaded           → record remote (snapshot) + local (post-write stat);
 * - version uploaded     → record remote (server result) + local (scan);
 * - moved locally        → record under the new path (rename keeps mtime);
 * - otherwise            → present on both sides ⇒ record scan + snapshot.
 * Plus one record per successfully committed NEW upload (server timestamp).
 *
 * Returns null when any upload result lacks the server timestamp (an older
 * API during rollout) - the caller then falls back to the read-back path
 * rather than guessing a timestamp and causing churn.
 */
function buildStateFromResults(
    pairId: string,
    scan: ScanResult,
    remoteById: Map<string, RemoteFile>,
    prev: SyncPairState,
    res: SyncResults,
    permanentFailures: Record<string, PermanentFailure>,
): SyncPairState | null {
    for (const u of res.uploadedNew) if (u.updatedAt === null) return null;
    for (const v of res.uploadedVersion) if (v.updatedAt === null) return null;

    const now = nowUnix();
    const files: Record<string, SyncFileRecord> = {};
    const failed = new Set(res.failedRemoteIds);
    const deletedRemote = new Set(res.deletedRemoteIds);
    const moved = new Map(res.movedLocal.map(m => [m.remoteId, m]));
    const versioned = new Map(res.uploadedVersion.map(v => [v.remoteId, v]));
    const pulled = new Map(res.downloaded.map(d => [d.remoteId, d]));

    for (const r of remoteById.values()) {
        if (failed.has(r.id)) {
            const old = prev.files[r.id];
            if (old) files[r.id] = old;
            continue;
        }
        if (deletedRemote.has(r.id)) continue;

        const pull = pulled.get(r.id);
        if (pull) {
            files[r.id] = {
                remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
                remoteSize: r.size, remoteUpdatedAt: r.updatedAt, remoteVersion: r.version,
                localPath: pull.relPath, localSize: pull.size, localMtimeMs: pull.mtimeMs, syncedAt: now,
            };
            continue;
        }

        const move = moved.get(r.id);
        const localPath = move ? move.toPath : r.relPath;
        // The scan predates a local move, so look the entry up at the old path.
        const l = scan.entries.get(move ? move.fromPath : localPath);
        if (!l || l.isDir) continue; // not present locally (e.g. just deleted) → not synced

        const ver = versioned.get(r.id);
        files[r.id] = {
            remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId,
            remoteSize: ver ? ver.size : r.size,
            remoteUpdatedAt: ver ? ver.updatedAt! : r.updatedAt,
            remoteVersion: ver ? ver.version : r.version,
            localPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
        };
    }

    // Uploads the withheld-subtree guard skipped. Their ids are absent from
    // remoteById - that absence is the whole reason they were skipped - so the
    // loop above cannot reach them, and without this they would drop out of
    // state and come back next cycle as untracked local files, which upload
    // and create their folders like any new file. Carrying the previous record
    // forward keeps them tracked, so the guard fires again rather than once.
    // The record is dropped as normal once the local file is gone.
    for (const id of res.skippedWithheldIds) {
        const old = prev.files[id];
        if (!old) continue;
        const l = scan.entries.get(old.localPath);
        if (!l || l.isDir) continue;
        files[id] = old;
    }

    // A tracked file whose upload failed although its remote record is not in
    // this snapshot (a stale listing, a refused commit, a same-name file the
    // server already holds). Same reasoning as the withheld ids above: keep
    // the old record so the file stays tracked. Dropping it is what let a
    // later run, once the listing caught up, see "unchanged locally, gone on
    // the server" and delete the edited local copy (bug report 2026-12-05,
    // issue 2). With the record kept, the next run compares it against the
    // real server file and uploads the edit as a new version.
    for (const id of res.failedRemoteIds) {
        if (remoteById.has(id) || files[id]) continue;
        const old = prev.files[id];
        if (!old) continue;
        const l = scan.entries.get(old.localPath);
        if (!l || l.isDir) continue;
        files[id] = old;
    }

    for (const u of res.uploadedNew) {
        const l = scan.entries.get(u.relPath);
        if (!l || l.isDir) continue;
        files[u.fileId] = {
            remoteId: u.fileId, remoteName: u.name, remoteFolderId: u.folderId,
            remoteSize: u.size, remoteUpdatedAt: u.updatedAt!, remoteVersion: u.version,
            localPath: u.relPath, localSize: l.size, localMtimeMs: l.mtimeMs, syncedAt: now,
        };
    }

    return { pairId, lastFullSyncAt: now, files, folders: {}, permanentFailures };
}

export interface CycleResult {
    plan: SyncAction[];
    applied: number;
    conflicts: number;
    failures: SyncFailure[];
    /**
     * Deletions the safety valve withheld this cycle, and why. They stay
     * pending (their state records are kept) - the caller should say so, not
     * report the run as a clean no-op.
     */
    heldBack: { count: number; reason: HoldReason | null; actions: ReconcilePlan["heldBack"] };
    /**
     * Writes from the server left out because the local path is sensitive and
     * the refusal was already reported (or, in a dry run, would be refused).
     * Not failures: the pair is otherwise in sync. See ./sensitive-sync.ts.
     */
    skippedSensitive: SensitiveSkip[];
}

export interface CycleOptions {
    /**
     * Re-attempt actions the server refused with a 403 in an earlier cycle.
     * `dosya sync run` sets this - an explicit run is the user asking to try
     * again now. `sync watch` does not, so a refused file is reported once and
     * then left alone until it changes locally. See ./permanent.ts.
     */
    retryPermanent?: boolean;
    /**
     * Apply deletions the mass-delete guard would hold back. `dosya sync run
     * --allow-deletes` sets it after the user has seen the warning. Never
     * lifts the hold for an incomplete scan or listing: those deletions are
     * not known to be real.
     */
    allowMassDelete?: boolean;
}

/**
 * One line telling the user that deletions were held back and how to proceed,
 * or null when nothing was held.
 */
export function describeHeldBack(held: CycleResult["heldBack"]): string | null {
    if (held.count === 0) return null;
    const n = `${held.count} deletion${held.count === 1 ? "" : "s"}`;
    switch (held.reason) {
        case "mass-delete":
            return `held back ${n}: this run would delete more than half of the tracked files. `
                + `Nothing was deleted and the files will not be copied back. `
                + `Run 'dosya sync run --allow-deletes' to apply them, or restore the files.`;
        case "local-incomplete":
            return `held back ${n}: a local folder could not be read, so missing files may not really be gone. `
                + `They stay pending until the whole folder can be read.`;
        case "remote-incomplete":
            return `held back ${n}: the server listing was incomplete. They stay pending until the next complete listing.`;
        default:
            return `held back ${n}.`;
    }
}

/** One full reconcile+apply cycle for a pair. `dryRun` plans without transferring. */
export async function runCycle(
    client: DosyaClient,
    pair: SyncPair,
    dryRun: boolean,
    onProgress?: SyncProgressFn,
    opts: CycleOptions = {},
): Promise<CycleResult> {
    const remote = new SyncRemote(client, pair.remoteWorkspaceId);
    const isExcluded = pairExcludes(pair);

    onProgress?.({ kind: "scan" });
    const scan = await scanLocal(pair.local, isExcluded, { oneFileSystem: pair.oneFileSystem });
    onProgress?.({ kind: "snapshot" });
    const snap = await remote.snapshot(pair.remoteFolderId);
    const remoteById = buildRemotePaths(snap.files, snap.folders, pair.remoteFolderId);
    const state = loadState(pair.id);

    const plan = reconcilePlan({
        local: scan.entries,
        remote: remoteById,
        state,
        mode: pair.syncMode,
        conflictStrategy: pair.conflictStrategy,
        localIncomplete: scan.incomplete,
        remoteIncomplete: snap.truncated,
        isExcluded,
        allowMassDelete: opts.allowMassDelete === true,
    });
    const planned = plan.actions;
    const heldBack = { count: plan.heldBack.length, reason: plan.holdReason, actions: plan.heldBack };
    if (plan.heldBack.length > 0) {
        debug(`sync: held back ${plan.heldBack.length} deletion(s) (${plan.holdReason})`);
    }

    // Leave out what the server already refused with a 403 for an unchanged
    // file - the reconciler plans it again every cycle, and without this the
    // watcher retried and logged each refusal forever.
    const gate = suppressPermanentFailures(planned, state.permanentFailures, scan.entries, opts.retryPermanent === true);
    if (gate.suppressed.length > 0) {
        debug(`sync: ${gate.suppressed.length} path(s) skipped after an earlier permission refusal; 'dosya sync run' retries them`);
    }

    // Leave out writes to sensitive local paths that were already refused and
    // reported for this same server file. A first-time one stays in the plan:
    // the executor refuses it and reports it. An explicit run does not retry
    // these - the answer is this pair's own setting, not the server's.
    const sens = gateSensitiveWrites(gate.actions, state.sensitiveRefusals ?? {}, remoteById, {
        allow: pair.allowSensitive === true,
        dryRun,
    });
    const actions = sens.actions;
    const skippedSensitive = sens.skipped;
    const skippedIds = [...new Set(skippedSensitive.map(s => s.remoteId))];
    if (skippedSensitive.length > 0) {
        debug(`sync: ${skippedSensitive.length} write(s) to sensitive local paths skipped (pair does not allow them)`);
    }

    if (dryRun) {
        return { plan: actions, applied: 0, conflicts: actions.filter(a => a.kind === "conflict").length, failures: [], heldBack, skippedSensitive };
    }

    // No actions → local and remote already agree. Persist state from the scan
    // and snapshot we already have and skip the finalize re-scan + re-snapshot
    // entirely - this is the common steady-state (e.g. a cron re-run of an
    // unchanged tree), where re-fetching a full paginated snapshot is pure waste.
    if (actions.length === 0) {
        const next = buildState(pair.id, scan, remoteById, gate.permanent);
        carryHeldBack(next.files, state, plan.heldBack);
        restoreRefused(next.files, state, skippedIds);
        next.sensitiveRefusals = sens.carried;
        saveState(next);
        return { plan: actions, applied: 0, conflicts: 0, failures: [], heldBack, skippedSensitive };
    }

    onProgress?.({
        kind: "plan",
        uploads: actions.filter(a => a.kind === "upload-new" || a.kind === "upload-update").length,
        downloads: actions.filter(a => a.kind === "download-new" || a.kind === "download-update" || a.kind === "conflict").length,
        deletes: actions.filter(a => a.kind === "delete-local" || a.kind === "delete-remote").length,
    });

    const result = await applyActions(remote, pair, actions, snap.folders, onProgress);

    onProgress?.({ kind: "finalize" });

    // This cycle's refusals join the carried-forward ones, stamped with the
    // local file's identity so a later local change lifts them.
    const permanent = recordPermanentFailures(gate.permanent, result.results.permanentFailures, scan.entries, nowUnix());

    // This cycle's sensitive refusals join the ones still standing, stamped
    // with the server file's identity so a new version is reported afresh.
    const sensitiveRefusals: Record<string, SensitiveRefusal> = { ...sens.carried };
    for (const r of result.results.refusedSensitive) {
        const rf = remoteById.get(r.remoteId);
        if (!rf) continue;
        sensitiveRefusals[r.remoteId] = {
            path: r.path, reason: r.reason,
            remoteUpdatedAt: rf.updatedAt, remoteSize: rf.size, remoteVersion: rf.version, refusedAt: nowUnix(),
        };
    }
    // A skipped write is, for the state, a write that did not happen: keep
    // the previous record exactly as a failed action does.
    result.results.failedRemoteIds.push(...skippedIds);

    // Build the next state from what this cycle actually did - no second scan,
    // no second snapshot. See buildStateFromResults.
    const built = buildStateFromResults(pair.id, scan, remoteById, state, result.results, permanent);
    if (built) {
        carryHeldBack(built.files, state, plan.heldBack);
        built.sensitiveRefusals = sensitiveRefusals;
        saveState(built);
    } else {
        // The server didn't return result timestamps (older API during rollout)
        // - fall back to the read-back: re-scan + re-snapshot and record what
        // both sides look like now.
        const scan2 = await scanLocal(pair.local, isExcluded, { oneFileSystem: pair.oneFileSystem });
        const snap2 = await remote.snapshot(pair.remoteFolderId);
        const remoteById2 = buildRemotePaths(snap2.files, snap2.folders, pair.remoteFolderId);
        const next = buildState(pair.id, scan2, remoteById2, permanent);
        carryHeldBack(next.files, state, plan.heldBack);
        restoreRefused(next.files, state, [...skippedIds, ...result.results.refusedSensitive.map(r => r.remoteId)]);
        next.sensitiveRefusals = sensitiveRefusals;
        saveState(next);
    }

    return { plan: actions, applied: result.applied, conflicts: result.conflicts, failures: result.failures, heldBack, skippedSensitive };
}
