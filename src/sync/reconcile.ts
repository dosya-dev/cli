import type { RemoteFile, SyncAction, SyncMode, ConflictStrategy, SyncPairState, SyncFileRecord } from "./types";
import type { LocalEntry } from "./scan";

export interface ReconcileInput {
    local: Map<string, LocalEntry>;
    remote: Map<string, RemoteFile>;   // keyed by remoteId
    state: SyncPairState;
    mode: SyncMode;
    conflictStrategy: ConflictStrategy;
    /** A local dir failed to read - suppress deletions (see the safety valve). */
    localIncomplete: boolean;
    /** The remote snapshot was truncated - suppress deletions for the same reason. */
    remoteIncomplete?: boolean;
    /**
     * The pair's exclude predicate (DEFAULT_IGNORES + excludes + .dosyaignore),
     * the same one the local scan used. Applied to the remote side here so an
     * ignored path is planned in neither direction: without it a remote file
     * at an ignored path is invisible locally, gets planned as download-new,
     * and overwrites the ignored local file the user told sync to leave alone.
     */
    isExcluded?: (relPath: string) => boolean;
    /** Lift the mass-delete hold (never the incomplete-scan holds). */
    allowMassDelete?: boolean;
    /**
     * Paths where an untracked local file and an untracked server file hold
     * the same bytes (size and SHA-256 checked by the engine). Nothing is
     * planned for them: the state built after the cycle pairs them. Without
     * this a run interrupted after its commit, but before the state was
     * saved, turned every file it had just uploaded into a keep-both conflict
     * with a byte-identical "conflicted copy".
     */
    identical?: Set<string>;
}

function remoteChanged(r: RemoteFile, rec: SyncFileRecord): boolean {
    return r.updatedAt !== rec.remoteUpdatedAt || r.size !== rec.remoteSize || r.version !== rec.remoteVersion;
}

function localChanged(l: LocalEntry, rec: SyncFileRecord): boolean {
    return l.mtimeMs !== rec.localMtimeMs || l.size !== rec.localSize;
}

/** Decide the action when both sides changed, honouring mode then strategy. */
function resolveBothChanged(
    path: string,
    remoteId: string,
    remote: RemoteFile,
    local: LocalEntry,
    mode: SyncMode,
    strategy: ConflictStrategy,
): SyncAction {
    if (mode === "push" || mode === "push-safe") {
        return { kind: "upload-update", relPath: path, localPath: path, folderId: null, remoteId };
    }
    if (mode === "pull" || mode === "pull-safe") {
        return { kind: "download-update", relPath: path, remoteId, localPath: path, size: remote.size };
    }
    if (strategy === "keep-both") {
        return { kind: "conflict", relPath: path, remoteId, localMtimeMs: local.mtimeMs, remoteUpdatedAt: remote.updatedAt, remoteSize: remote.size };
    }
    // last-write-wins: the newer side wins (remote seconds vs local ms→s).
    return remote.updatedAt >= Math.floor(local.mtimeMs / 1000)
        ? { kind: "download-update", relPath: path, remoteId, localPath: path, size: remote.size }
        : { kind: "upload-update", relPath: path, localPath: path, folderId: null, remoteId };
}

/**
 * A tracked file the server renamed or moved, still at its old local path.
 *
 * The rename alone used to be the whole plan: the local file moved and the
 * next state record took the new remote metadata as "in sync". A new version
 * uploaded on the server, or an edit made locally, in the same window was
 * silently absorbed: the two sides differed while every later run reported
 * nothing to do (bug report 2026-12-05, issues 5 and 6).
 *
 * The content step is planned against the OLD local path and the NEW remote
 * path. The executor runs transfers before local moves, so a download lands
 * on the file before it moves, and an upload reads it before it moves; the
 * upload's name and folder come from `relPath`, which is the renamed one. A
 * keep-both conflict instead keeps the local edit as a conflicted copy at
 * the old path and pulls the server's version to the new path, so no move is
 * needed at all.
 */
function planRenamed(
    oldPath: string,
    remoteId: string,
    remote: RemoteFile,
    local: LocalEntry,
    rec: SyncFileRecord,
    mode: SyncMode,
    strategy: ConflictStrategy,
): SyncAction[] {
    const newPath = remote.relPath;
    const move: SyncAction = { kind: "move-local", fromPath: oldPath, toPath: newPath, remoteId };
    const rC = remoteChanged(remote, rec);
    const lC = localChanged(local, rec);
    if (!rC && !lC) return [move];

    let content: SyncAction;
    if (rC && lC) {
        content = resolveBothChanged(newPath, remoteId, remote, local, mode, strategy);
    } else if (rC) {
        content = { kind: "download-update", relPath: newPath, remoteId, localPath: newPath, size: remote.size };
    } else {
        content = { kind: "upload-update", relPath: newPath, localPath: newPath, folderId: null, remoteId };
    }
    if (content.kind === "conflict") return [{ ...content, localPath: oldPath }];
    if (content.kind === "download-update" || content.kind === "upload-update") {
        return [{ ...content, localPath: oldPath }, move];
    }
    return [content, move];
}

function allowedInMode(kind: SyncAction["kind"], mode: SyncMode): boolean {
    const isDownload = kind === "download-new" || kind === "download-update" || kind === "move-local";
    const isUpload = kind === "upload-new" || kind === "upload-update";
    const isDeleteLocal = kind === "delete-local";
    const isDeleteRemote = kind === "delete-remote";
    switch (mode) {
        case "two-way": return true;
        case "push": return isUpload || isDeleteRemote;
        case "push-safe": return isUpload;
        case "pull": return isDownload || isDeleteLocal;
        case "pull-safe": return isDownload;
        default: return true;
    }
}

/**
 * Three-way reconcile: local scan vs remote snapshot vs last-synced state.
 * Pure - no I/O. Emits the actions the executor should apply.
 */
export function reconcile(input: ReconcileInput): SyncAction[] {
    return reconcilePlan(input).actions;
}

/** Why the safety valve held deletions back (see ReconcilePlan.heldBack). */
export type HoldReason = "local-incomplete" | "remote-incomplete" | "mass-delete";

export interface ReconcilePlan {
    actions: SyncAction[];
    /**
     * Deletions the safety valve withheld this cycle. They are NOT decisions
     * to keep the file: the engine must carry their state records forward so
     * the same deletions are planned (and held) again next cycle. Dropping
     * the records instead made the surviving copy look new, and the next run
     * re-uploaded or re-downloaded everything the user had just deleted
     * (bug report 2026-12-05, issues 3 and 4).
     */
    heldBack: Extract<SyncAction, { kind: "delete-local" | "delete-remote" }>[];
    holdReason: HoldReason | null;
    /**
     * push / push-safe: tracked files the server renamed or moved. The mode
     * does not rename local files, so the local file stays where it is and
     * the engine records it there, against the server file's new name (by
     * remoteId -> local path). Without this the record was dropped, the
     * local file read as new on the next run and was uploaded again under
     * its old name: a duplicate on the server.
     */
    keepLocalPath: Map<string, string>;
    /**
     * push / push-safe: tracked files whose content changed on the server
     * while the local copy did not. The mode does not download, so the two
     * sides now differ. The engine keeps the previous record (so this is
     * seen again every run instead of being absorbed as "in sync") and the
     * run reports it. A later local change uploads over it as usual.
     */
    diverged: { remoteId: string; relPath: string }[];
}

export function reconcilePlan(input: ReconcileInput): ReconcilePlan {
    const { state, mode, conflictStrategy } = input;

    const localFiles = new Map<string, LocalEntry>();
    for (const [rel, e] of input.local) if (!e.isDir) localFiles.set(rel, e);
    // Drop ignored remote paths before anything is planned for them. A tracked
    // file that became ignored then looks absent on both sides and is left alone.
    const remoteFiles = new Map<string, RemoteFile>();
    for (const [id, r] of input.remote) if (!input.isExcluded?.(r.relPath)) remoteFiles.set(id, r);
    const remoteByPath = new Map<string, RemoteFile>();
    for (const r of remoteFiles.values()) remoteByPath.set(r.relPath, r);

    const actions: SyncAction[] = [];
    const processedPaths = new Set<string>();
    const processedRemoteIds = new Set<string>();

    // 1) Tracked records (state keyed by remoteId).
    for (const [remoteId, rec] of Object.entries(state.files)) {
        processedRemoteIds.add(remoteId);
        const remote = remoteFiles.get(remoteId);
        const oldPath = rec.localPath;

        // Remote moved/renamed since last sync.
        if (remote && remote.relPath !== oldPath) {
            const localAtOld = localFiles.get(oldPath);
            if (localAtOld && !localFiles.has(remote.relPath)) {
                actions.push(...planRenamed(oldPath, remoteId, remote, localAtOld, rec, mode, conflictStrategy));
            } else if (!localAtOld && !localFiles.has(remote.relPath)) {
                // local gone entirely - pull it back at the new path
                actions.push({ kind: "download-new", relPath: remote.relPath, remoteId, localPath: remote.relPath, size: remote.size });
            }
            processedPaths.add(oldPath);
            processedPaths.add(remote.relPath);
            continue;
        }

        const local = localFiles.get(oldPath);
        if (remote && local) {
            const rC = remoteChanged(remote, rec);
            const lC = localChanged(local, rec);
            if (rC && lC) {
                actions.push(resolveBothChanged(oldPath, remoteId, remote, local, mode, conflictStrategy));
            } else if (rC) {
                actions.push({ kind: "download-update", relPath: oldPath, remoteId, localPath: oldPath, size: remote.size });
            } else if (lC) {
                actions.push({ kind: "upload-update", relPath: oldPath, localPath: oldPath, folderId: null, remoteId });
            }
            processedPaths.add(oldPath);
        } else if (remote && !local) {
            // Local deleted since last sync.
            if (remoteChanged(remote, rec)) {
                actions.push({ kind: "download-new", relPath: remote.relPath, remoteId, localPath: remote.relPath, size: remote.size });
            } else {
                actions.push({ kind: "delete-remote", remoteId, relPath: oldPath });
            }
            processedPaths.add(oldPath);
            processedPaths.add(remote.relPath);
        } else if (!remote && local) {
            // Remote deleted since last sync - or withheld, which looks the
            // same from here. `remoteVanished` keeps that distinction from
            // being lost: the executor must not create the file's remote
            // folder chain, because doing so would rebuild a withheld subtree
            // as fresh, unrestricted folders. See SyncAction in ./types.
            if (localChanged(local, rec)) {
                actions.push({ kind: "upload-new", relPath: oldPath, localPath: oldPath, folderId: null, remoteId, remoteVanished: true });
            } else {
                actions.push({ kind: "delete-local", localPath: oldPath, remoteId, relPath: oldPath });
            }
            processedPaths.add(oldPath);
        }
        // !remote && !local: both gone - nothing to do.
    }

    // 2) Untracked local files.
    for (const [rel, entry] of localFiles) {
        if (processedPaths.has(rel)) continue;
        const remoteHere = remoteByPath.get(rel);
        if (remoteHere && !processedRemoteIds.has(remoteHere.id) && input.identical?.has(rel)) {
            // Same bytes on both sides: already in sync, nothing to move.
            processedRemoteIds.add(remoteHere.id);
        } else if (remoteHere && !processedRemoteIds.has(remoteHere.id)) {
            // Both sides introduced a file at the same path - treat as a conflict.
            actions.push(resolveBothChanged(rel, remoteHere.id, remoteHere, entry, mode, conflictStrategy));
            processedRemoteIds.add(remoteHere.id);
        } else {
            actions.push({ kind: "upload-new", relPath: rel, localPath: rel, folderId: null });
        }
        processedPaths.add(rel);
    }

    // 3) Untracked remote files.
    for (const r of remoteFiles.values()) {
        if (processedRemoteIds.has(r.id) || processedPaths.has(r.relPath)) continue;
        actions.push({ kind: "download-new", relPath: r.relPath, remoteId: r.id, localPath: r.relPath, size: r.size });
        processedRemoteIds.add(r.id);
    }

    // 4) Mode gating.
    const gated = actions.filter(a => allowedInMode(a.kind, mode));
    const keepLocalPath = new Map<string, string>();
    const diverged: ReconcilePlan["diverged"] = [];
    if (mode === "push" || mode === "push-safe") {
        for (const a of actions) {
            if (a.kind === "move-local") keepLocalPath.set(a.remoteId, a.fromPath);
            if (a.kind === "download-update") {
                // Content, not metadata: a rename alone moves updated_at too,
                // and is not a change to report. A new upload bumps the version.
                const rec = state.files[a.remoteId];
                const r = remoteFiles.get(a.remoteId);
                if (rec && r && (r.version !== rec.remoteVersion || r.size !== rec.remoteSize)) {
                    diverged.push({ remoteId: a.remoteId, relPath: a.localPath });
                }
            }
        }
    }

    // 5) Deletion safety valve - never let a transient read failure or a
    //    suspicious mass-delete wipe a side.
    const deletes = gated.filter((a): a is ReconcilePlan["heldBack"][number] => a.kind === "delete-local" || a.kind === "delete-remote");
    const storedCount = Object.keys(state.files).length;
    const massDelete = !input.allowMassDelete && storedCount > 10 && deletes.length > 5 && deletes.length > storedCount * 0.5;
    const holdReason: HoldReason | null = input.localIncomplete ? "local-incomplete"
        : input.remoteIncomplete ? "remote-incomplete"
        : massDelete ? "mass-delete"
        : null;
    if (holdReason && deletes.length > 0) {
        return {
            actions: gated.filter(a => a.kind !== "delete-local" && a.kind !== "delete-remote"),
            heldBack: deletes,
            holdReason,
            keepLocalPath,
            diverged,
        };
    }
    return { actions: gated, heldBack: [], holdReason: null, keepLocalPath, diverged };
}
