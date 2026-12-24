/**
 * What a `sync run` tells a script: one status per pair, one result per file,
 * and an exit code that never reads as success when work was left undone.
 *
 * Before this, a run that uploaded nothing, or held back deletions, or failed
 * half its files exited 0 or 1 with a one-line summary, and a backup script
 * could not tell which files were safe on the server.
 */
import { EXIT } from "../output";
import type { SyncAction } from "./types";
import type { SyncFailure } from "./executor";

/**
 * ok      everything planned was done and nothing is pending
 * partial some work was done, but files failed or deletions were held back
 * failed  work was planned and none of it was done
 */
export type RunStatus = "ok" | "partial" | "failed";

export interface CycleOutcome {
    applied: number;
    failures: SyncFailure[];
    heldBack: { count: number };
    /** Local paths the scan could not read (see ScanResult.unreadable). */
    unreadable?: string[];
    /** push / push-safe: files whose server copy changed and was not downloaded. */
    diverged?: unknown[];
    /** Local paths the scan left out: too deep or too large (see ScanResult.skipped). */
    skippedLocal?: unknown[];
    /** Changes made here in a folder that is locked on dosya. */
    locked?: { waiting: number };
}

export function cycleStatus(r: CycleOutcome): RunStatus {
    const hard = r.failures.filter(f => !f.pending);
    if (hard.length > 0) return r.applied > 0 ? "partial" : "failed";
    if (r.failures.length > 0) return "partial";
    if (r.heldBack.count > 0) return "partial";
    // A folder that could not be read was not synced, whatever else was.
    if ((r.unreadable?.length ?? 0) > 0) return "partial";
    if ((r.diverged?.length ?? 0) > 0) return "partial";
    if ((r.skippedLocal?.length ?? 0) > 0) return "partial";
    if ((r.locked?.waiting ?? 0) > 0) return "partial";
    return "ok";
}

/** The exit code for a whole run: the worst status of any pair wins. */
export function exitCodeForStatuses(statuses: RunStatus[]): number {
    if (statuses.includes("failed")) return EXIT.ERROR;
    if (statuses.includes("partial")) return EXIT.PARTIAL;
    return EXIT.OK;
}

/** The root-relative path an action is about (the old path, for a local move). */
export function actionPath(a: SyncAction): string {
    if (a.kind === "move-local") return a.fromPath;
    return a.relPath;
}

export interface FileResult {
    action: SyncAction["kind"];
    path: string;
    status: "done" | "failed";
    error?: string;
}

/**
 * One entry per planned action. An action is `failed` when a failure names
 * its path (case-sensitive, as the server and the sync state are), and
 * `done` otherwise. A failure with no path (none are left in the executor,
 * but an older one would be) marks every action of its kind failed, so an
 * unattributed failure can never make a file look safe.
 */
export function perFileResults(plan: SyncAction[], failures: SyncFailure[]): FileResult[] {
    const byPath = new Map<string, string>();
    const pathless: { kind: string; error: string }[] = [];
    for (const f of failures) {
        // These name a local file whose name another one has on the server.
        // Its own upload, under the name it was given there, may well be done.
        if (f.pending && /^(name-in-use|renamed-on-dosya) /.test(f.action)) continue;
        if (f.path !== undefined) {
            if (!byPath.has(f.path)) byPath.set(f.path, f.error);
        } else {
            pathless.push({ kind: f.action.split(" ")[0], error: f.error });
        }
    }
    return plan.map((a): FileResult => {
        const path = actionPath(a);
        const err = byPath.get(path)
            ?? (a.kind === "move-local" ? byPath.get(a.toPath) : undefined)
            // Local-side failures (delete-local, a refused download target)
            // are reported under the local path, which can differ in case.
            ?? ("localPath" in a && a.localPath ? byPath.get(a.localPath) : undefined)
            ?? pathless.find(p => a.kind.startsWith(p.kind) || p.kind.startsWith(a.kind))?.error;
        return err === undefined
            ? { action: a.kind, path, status: "done" }
            : { action: a.kind, path, status: "failed", error: err };
    });
}
