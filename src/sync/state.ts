import { randomInt } from "crypto";
import { join } from "path";
import { mkdirSync, existsSync, writeFileSync, renameSync, unlinkSync, readFileSync } from "fs";
import { getConfigDir, assertSafeConfigDir, mayReadConfigDir } from "../config";
import { syncStateDir } from "./config";
import type { SyncPairState } from "./types";

/**
 * A file of one pair in the state folder. Ids are checked when the config is
 * loaded (loadSyncConfig); this makes sure that whatever else hands one in,
 * it can only name a file in that folder.
 */
function pairFile(pairId: string, suffix: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(pairId)) throw new Error(`not a sync pair id: ${JSON.stringify(pairId)}`);
    return join(syncStateDir(), `${pairId}${suffix}`);
}

function statePath(pairId: string): string {
    return pairFile(pairId, ".json");
}

/**
 * Marker left beside a damaged state file. It holds the path the damaged file
 * was moved to, and it keeps the pair refusing to run until the user resets
 * it: without the marker the next run would find no state file at all and
 * read that as a fresh pair, which is the very thing the refusal prevents.
 */
function damagedMarkerPath(pairId: string): string {
    return pairFile(pairId, ".damaged");
}

/**
 * The pair's sync state could not be read. The pair must not run: an empty
 * state stands for "nothing was ever synced", so every file deleted on one
 * side since the last run would read as new on the other and be copied
 * back, and every local file would be paired again from scratch.
 */
export class SyncStateDamagedError extends Error {
    constructor(public readonly pairId: string, public readonly backupPath: string | null, detail: string) {
        super(
            `the sync state of pair ${pairId} is damaged (${detail}), so this pair was not synced: `
            + `running it without the state would bring back files deleted since the last run. `
            + (backupPath ? `The damaged file was kept at ${backupPath}. ` : "")
            + `To start this pair over, run 'dosya sync reset ${pairId}': the next run then compares both sides from scratch `
            + `and deletes nothing.`,
        );
        this.name = "SyncStateDamagedError";
    }
}

/** True for a parsed value that has the shape of a saved state. */
function looksLikeState(v: unknown): v is Partial<SyncPairState> {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    const s = v as Record<string, unknown>;
    for (const key of ["files", "folders", "permanentFailures", "sensitiveRefusals"]) {
        const f = s[key];
        if (f !== undefined && (typeof f !== "object" || f === null || Array.isArray(f))) return false;
    }
    return true;
}

/**
 * Load a pair's state. A missing file is a pair that never synced (empty
 * state). Anything else that cannot be read - garbage, a truncated write, a
 * file the user cannot read - throws SyncStateDamagedError instead of being
 * read as empty: that used to bring deleted files back without a word.
 */
export function loadState(pairId: string): SyncPairState {
    const path = statePath(pairId);
    const marker = damagedMarkerPath(pairId);
    const never: SyncPairState = { pairId, lastFullSyncAt: 0, files: {}, folders: {}, permanentFailures: {} };
    if (!mayReadConfigDir(getConfigDir())) return never;
    if (existsSync(marker)) {
        let backup: string | null = null;
        try { backup = readFileSync(marker, "utf8").trim() || null; } catch { /* the message just names no file */ }
        throw new SyncStateDamagedError(pairId, backup, "found damaged on an earlier run");
    }

    let text: string;
    try {
        text = readFileSync(path, "utf8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return never;
        // Unreadable but present (permissions, I/O error): not damaged, so
        // nothing is moved, but the pair still must not run without it.
        throw new SyncStateDamagedError(pairId, null, `cannot read ${path}: ${(err as Error).message}`);
    }

    let parsed: unknown;
    let detail: string | null = null;
    try {
        parsed = JSON.parse(text);
        if (!looksLikeState(parsed)) detail = "not a sync state";
    } catch (err) {
        detail = `not valid JSON: ${(err as Error).message}`;
    }
    if (detail !== null) {
        const backup = `${path}.corrupt-${Date.now()}`;
        let kept: string | null = null;
        try { renameSync(path, backup); kept = backup; } catch { /* left in place; it still blocks the pair */ }
        try { writeFileSync(marker, kept ?? path, { mode: 0o600 }); } catch { /* the state file itself still blocks */ }
        throw new SyncStateDamagedError(pairId, kept ?? path, detail);
    }

    const s = parsed as Partial<SyncPairState>;
    return {
        pairId,
        lastFullSyncAt: s.lastFullSyncAt ?? 0,
        files: s.files ?? {},
        ...(s.ignored ? { ignored: s.ignored } : {}),
        folders: s.folders ?? {},
        permanentFailures: s.permanentFailures ?? {},
        sensitiveRefusals: s.sensitiveRefusals ?? {},
    };
}

export function saveState(state: SyncPairState): void {
    assertSafeConfigDir(getConfigDir());
    const target = statePath(state.pairId);
    const dir = syncStateDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}${randomInt(1_000_000_000)}.tmp`; // random + "wx": no planted link is written through
    try {
        writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
        renameSync(tmp, target);
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
        throw err;
    }
}

/**
 * Forget a pair's state, and the damaged-state marker with it. A backup of a
 * damaged state (`.corrupt-<time>`) is left for the user.
 */
export function removeState(pairId: string): void {
    assertSafeConfigDir(getConfigDir());
    for (const path of [statePath(pairId), damagedMarkerPath(pairId)]) {
        try { unlinkSync(path); } catch { /* already gone */ }
    }
}
