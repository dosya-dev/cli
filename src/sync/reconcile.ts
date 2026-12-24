import type { RemoteFile, SyncAction, SyncMode, ConflictStrategy, SyncPairState, SyncFileRecord, LocalStamp } from "./types";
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
    /** See CycleOptions.deletionsBefore. */
    deletionsBefore?: string;
    /** New files of a renamed folder that have no record, because sync refuses to write them (see countRenamedElsewhere). */
    renamedButRefused?: number;
    /**
     * Local paths whose deletion on dosya the server refused, and that is not
     * tried again now (see ./permanent.ts). It is planned all the same, but it
     * deletes nothing, so it does not count when the deletions are weighed:
     * a few old refusals would hold back every later deletion.
     */
    refusedDeletions?: Set<string>;
    /**
     * Whether a server file and the local file at a path hold the same bytes,
     * by SHA-256; undefined while nobody has compared them. A pair that does
     * needs no transfer and is recorded as it is. Without this a run
     * interrupted after its commit, but before the state was saved, turned
     * every file it had just uploaded into a keep-both conflict with a
     * byte-identical "conflicted copy". See ReconcilePlan.compare.
     */
    sameBytes?: (remoteId: string, localPath: string) => boolean | undefined;
    /**
     * Whether the local file at a path still holds the bytes its record was
     * made for, by SHA-256; undefined while nobody has looked. `recordId` is
     * the server file the record names.
     */
    asRecorded?: (recordId: string, localPath: string) => boolean | undefined;
    /**
     * Local paths that exist on disk but the scan did not, or could not, look
     * at: a folder deeper than the scan goes, a file over the size limit, a
     * symlink or special file, a folder on another filesystem. A tracked file
     * missing from the scan at such a path is not known to be deleted, so its
     * server copy is never deleted for it.
     */
    localUnseen?: (relPath: string) => boolean;
}

/** Something the plan left alone on purpose that the user should hear about. */
export interface ReconcileNotice {
    /**
     * renamed-into-excluded: the server moved a tracked file into a path this
     *   pair ignores. The local copy is kept, not deleted.
     * rename-target-occupied: the server renamed a tracked file onto a path
     *   where a different local file already sits. Neither is touched.
     * different-file: a server file and a local file have the same path but do
     *   not belong together: one of them has its counterpart under another
     *   name, because it was renamed there and not here. Neither is touched.
     */
    kind: "renamed-into-excluded" | "rename-target-occupied" | "different-file";
    remoteId: string;
    /** The local file's path (unchanged). */
    localPath: string;
    /** Where the server file now is. */
    remotePath: string;
    /**
     * The local file in the way moves away or is deleted in this run, or in
     * one of the next (a chain of renames): the person has nothing to do.
     */
    settlesItself?: true;
    /** A push mode: the local file was not uploaded, because its name is taken on the server. */
    notUploaded?: true;
}

/** A server file a push mode did not download, although it differs from the local file of its name. */
export interface Diverged {
    remoteId: string;
    relPath: string;
    /** It is a new file under the old name of one that was renamed there. The file here is in sync with that one. */
    underOldName?: true;
}

/**
 * Whether the server copy was touched at all since the last sync: content or
 * metadata. Only used where a "yes" is the cautious answer (a file deleted
 * locally is pulled back rather than deleted on the server).
 */
function remoteTouched(r: RemoteFile, rec: SyncFileRecord): boolean {
    return r.updatedAt !== rec.remoteUpdatedAt || remoteContentChanged(r, rec);
}

/**
 * Whether the server holds different bytes than at the last sync. Every new
 * upload bumps the version (and usually the size); a rename, a move, a
 * restore from the trash or a sync-flag change moves `updated_at` only.
 * Reading a bare `updated_at` change as new content made a server-side
 * rename look like an edit, and with last-write-wins the rename's newer
 * timestamp beat an unsynced local edit, which was overwritten and lost.
 */
function remoteContentChanged(r: RemoteFile, rec: SyncFileRecord): boolean {
    return r.version !== rec.remoteVersion || r.size !== rec.remoteSize;
}

function localChanged(l: LocalEntry, rec: SyncFileRecord): boolean {
    return l.mtimeMs !== rec.localMtimeMs || l.size !== rec.localSize;
}

/**
 * True when a record's two sizes differ. The server stores exactly the bytes
 * it is sent, so such a record never described one file on both sides: an
 * older version made it for two files nobody had compared, or for a file that
 * changed while it was being uploaded. Nothing is deleted on its word.
 */
function neverMatched(rec: SyncFileRecord): boolean {
    return rec.localSize !== rec.remoteSize && !rec.sizesMayDiffer;
}

/** Whether the local file was saved after the server stored its version. The server counts in seconds. */
function savedLater(local: LocalEntry, r: RemoteFile): boolean {
    return Math.floor(local.mtimeMs / 1000) > r.updatedAt;
}

/** The local file a download-update or delete-local was planned against (see SyncAction). */
function stampOf(l: LocalEntry): LocalStamp {
    return { size: l.size, mtimeMs: l.mtimeMs };
}

/** Put the server's bytes over the local file. `localPath` differs from the server's path for a file renamed there. */
function downloadOver(r: RemoteFile, localPath: string, local: LocalEntry): Extract<SyncAction, { kind: "download-new" | "download-update" }> {
    return { kind: "download-update", relPath: r.relPath, remoteId: r.id, localPath, size: r.size, expectLocal: stampOf(local) };
}

/** Send the local file as a new version of the server file. */
function uploadOver(r: RemoteFile, localPath: string): SyncAction {
    return { kind: "upload-update", relPath: r.relPath, localPath, folderId: null, remoteId: r.id };
}

/** Keep the local file as a conflicted copy, and put the server's file in its place. */
function keepBoth(r: RemoteFile, localPath: string, local: LocalEntry): SyncAction {
    return {
        kind: "conflict", relPath: r.relPath, remoteId: r.id, localMtimeMs: local.mtimeMs, remoteUpdatedAt: r.updatedAt, remoteSize: r.size,
        ...(localPath === r.relPath ? {} : { localPath }),
    };
}

/** Decide the action when both sides changed, honouring mode then strategy. */
function resolveBothChanged(
    r: RemoteFile,
    localPath: string,
    local: LocalEntry,
    mode: SyncMode,
    strategy: ConflictStrategy,
): SyncAction {
    if (mode === "push" || mode === "push-safe") return uploadOver(r, localPath);
    if (strategy === "keep-both") return keepBoth(r, localPath, local);
    if (mode === "pull" || mode === "pull-safe") return downloadOver(r, localPath, local);
    // last-write-wins: the newer side wins.
    return savedLater(local, r) ? uploadOver(r, localPath) : downloadOver(r, localPath, local);
}

/**
 * The record each local path belongs to. The file at a path can be the copy of
 * one server file only, so of several records for one path one keeps it and
 * the others are stale: their server files count as never seen. buildRecords
 * makes no such pairs; older versions did, when a run left the record of a
 * gone or renamed file in place and recorded the new holder of its name next
 * to it.
 */
function assignPaths(
    files: Record<string, SyncFileRecord>,
    remote: Map<string, RemoteFile>,
    local: Map<string, LocalEntry>,
): { ownerOf: Map<string, SyncFileRecord>; stale: Set<string> } {
    // The lowest rank keeps the path. The server file that has the name now is
    // the one that was recorded unseen, so it comes last. Of the records whose
    // server file is gone, one that says the local file was edited keeps it.
    const rank = (rec: SyncFileRecord): number => {
        const r = remote.get(rec.remoteId);
        if (r) return r.relPath === rec.localPath ? 3 : 0;
        const l = local.get(rec.localPath);
        return l && (localChanged(l, rec) || neverMatched(rec)) ? 1 : 2;
    };
    const ownerOf = new Map<string, SyncFileRecord>();
    const stale = new Set<string>();
    for (const rec of Object.values(files)) {
        const other = ownerOf.get(rec.localPath);
        const wins = !other || rank(rec) < rank(other);
        if (other) stale.add((wins ? other : rec).remoteId);
        if (wins) ownerOf.set(rec.localPath, rec);
    }
    return { ownerOf, stale };
}

function allowedInMode(kind: SyncAction["kind"], mode: SyncMode): boolean {
    // A keep-both conflict writes on this computer only, so a pull may do it.
    const isDownload = kind === "download-new" || kind === "download-update" || kind === "move-local" || kind === "conflict";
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

/**
 * Why the safety valve held deletions back (see ReconcilePlan.heldBack).
 * The planner only knows "local-incomplete"; the engine, which knows WHY the
 * scan was incomplete, reports "local-unscanned" instead when no folder
 * failed to read and the scan only left out paths beyond its reach (folders
 * nested too deep, files over the size limit).
 */
export type HoldReason = "local-incomplete" | "local-unscanned" | "remote-incomplete" | "mass-delete" | "still-changing";

/** The planned deletions as one string, to tell whether two runs plan the same ones. */
export function deletionKey(deletes: ReconcilePlan["heldBack"]): string {
    return deletes.map(d => `${d.kind} ${d.remoteId}`).sort().join("\n");
}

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
     * Pairs that hold the same bytes, by checksum: server id -> local path.
     * Nothing is transferred for them; the engine records them as synced.
     */
    matched: Map<string, string>;
    /**
     * Pairs whose bytes nobody has compared, and where it matters. Two files
     * of one size were taken for different ones, a doubtful record (see
     * neverMatched) was left alone. The engine compares them, and plans again
     * when that was not right (see ReconcileInput.sameBytes). With `asRecorded`
     * the local file is compared with its own record instead.
     */
    compare: { remoteId: string; localPath: string; asRecorded?: true }[];
    /**
     * Files that lost their name on the server, to a rename or to another
     * file, while the copy here still has it: server id -> local path. Until
     * that path has a record of another file, the old record stays: it is
     * what tells an old copy here from a fresh edit.
     */
    replaced: Map<string, string>;
    /** Records to forget: the file at their path is the copy of another server file. */
    staleClaims: Set<string>;
    /**
     * push / push-safe: tracked files whose content changed on the server
     * while the local copy did not, a file replaced there included. The mode
     * does not download, so the two sides now differ. The previous record
     * stays as it was (so this is seen again every run instead of being
     * absorbed as "in sync") and the run reports it. A later local change
     * uploads over it as usual. A new file under the old name of a renamed one
     * is listed here too: nothing about it is wrong, and nothing will change.
     */
    diverged: Diverged[];
    /**
     * Tracked files whose record stays exactly as it is: those the plan left
     * alone on purpose (see ReconcileNotice), and those a scan or a listing
     * that did not see everything cannot tell anything about.
     */
    keepRecords: string[];
    notices: ReconcileNotice[];
    /** pull / pull-safe: local paths of tracked files that were edited here. Not uploaded, and still edits on the next run. */
    localEdits: string[];
}

/**
 * Largest file that is read again on every run just because one side has a
 * newer time or version, which this mode does nothing about. A bigger one (a
 * disk image in use) counts as changed without a look.
 */
const RECHECK_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Mark the notices about a name that `actions` free, or that a later run will
 * (see ReconcileNotice). `actions` are the final ones, without what was
 * refused after the plan was made.
 */
export function markWhatSettles(notices: ReconcileNotice[], actions: SyncAction[]): void {
    const freed = new Set(actions.flatMap(a => a.kind === "move-local" ? [a.fromPath]
        : a.kind === "delete-local" ? [a.localPath]
        : a.kind === "conflict" && a.localPath ? [a.localPath] : []));
    // Local path -> the renamed file there that waits for another name. Seen
    // from a freed name, each file that waits for it frees its own in turn.
    const waitingFor = new Map(notices.flatMap(n => (n.kind === "rename-target-occupied" ? [[n.remotePath, n] as const] : [])));
    for (const path of freed) {
        const n = waitingFor.get(path);
        if (!n) continue;
        n.settlesItself = true;
        freed.add(n.localPath);
    }
    for (const n of notices) if (n.kind === "different-file" && !n.notUploaded && freed.has(n.localPath)) n.settlesItself = true;
}

export function reconcilePlan(input: ReconcileInput): ReconcilePlan {
    const { state, mode, conflictStrategy } = input;
    // Push modes never write or delete local files: the local copy is the
    // source of truth and stays where it is, whatever the server did.
    const pushMode = mode === "push" || mode === "push-safe";
    const pullMode = mode === "pull" || mode === "pull-safe";

    const localFiles = new Map<string, LocalEntry>();
    for (const [rel, e] of input.local) if (!e.isDir) localFiles.set(rel, e);
    // Ignored remote paths are planned in neither direction. A tracked file
    // that became ignored then looks absent on both sides and is left alone.
    // They are kept apart, not thrown away: a tracked file the server moved
    // INTO an ignored path is still there, and must not read as deleted.
    const remoteFiles = new Map<string, RemoteFile>();
    const excludedRemote = new Map<string, RemoteFile>();
    for (const [id, r] of input.remote) {
        if (input.isExcluded?.(r.relPath)) excludedRemote.set(id, r);
        else remoteFiles.set(id, r);
    }
    const { ownerOf, stale: staleClaims } = assignPaths(state.files, input.remote, localFiles);
    const isTracked = (remoteId: string) => state.files[remoteId] !== undefined && !staleClaims.has(remoteId);

    // The server keeps one file per name. Two under one name are a listing
    // that changed while it was read: the tracked one counts, and the next
    // listing shows which of them is left.
    const remoteByPath = new Map<string, RemoteFile>();
    for (const r of remoteFiles.values()) {
        const other = remoteByPath.get(r.relPath);
        if (!other || !isTracked(other.id)) remoteByPath.set(r.relPath, r);
    }

    const actions: SyncAction[] = [];
    const processedPaths = new Set<string>();
    const processedRemoteIds = new Set<string>();
    const matched = new Map<string, string>();
    const compare: ReconcilePlan["compare"] = [];
    const replaced = new Map<string, string>();
    const diverged: ReconcilePlan["diverged"] = [];
    const keepRecords = new Set<string>();
    const notices: ReconcileNotice[] = [];

    /** Whether the two hold the same bytes; asks the engine to find out when nobody has yet. */
    const checksumsMatch = (r: RemoteFile, localPath: string): boolean | undefined => {
        const known = input.sameBytes?.(r.id, localPath);
        if (known === undefined && r.contentHash) compare.push({ remoteId: r.id, localPath });
        return known;
    };
    /** The same for two files whose sizes can be trusted: two sizes are two files, and need no look. */
    const sameBytes = (r: RemoteFile, localPath: string): boolean =>
        localFiles.get(localPath)?.size === r.size && checksumsMatch(r, localPath) === true;

    /**
     * Whether a local file with another time than in its record was only saved
     * again: restored from a backup, copied, checked out once more. Its bytes
     * are the old ones, so it is no edit. Undefined when nobody can tell.
     */
    const savedAgain = (rec: SyncFileRecord, localPath: string, local: LocalEntry): boolean | undefined => {
        if (local.size !== rec.localSize) return false;
        if (!rec.sha256) return undefined;
        const known = input.asRecorded?.(rec.remoteId, localPath);
        if (known === undefined) compare.push({ remoteId: rec.remoteId, localPath, asRecorded: true });
        return known;
    };

    /**
     * A push mode found no proof that the two are the same. Said on every run,
     * except while the server is still hashing a file of the same size: it may
     * well be the same, and a later run knows.
     */
    const differs = (r: RemoteFile, localPath: string, local: LocalEntry): null => {
        if (!(r.hashPending && r.size === local.size)) diverged.push({ remoteId: r.id, relPath: localPath });
        return null;
    };

    const match = (r: RemoteFile, localPath: string): null => { matched.set(r.id, localPath); return null; };

    /**
     * Whether the file here at the new name of a renamed server file is its
     * copy: it holds the same bytes, and is not the copy of another server
     * file. That one can do without it only when it finds its own under its
     * new name (two equal files that swapped names). Otherwise it takes its
     * file along, and a record for the name would read as a deletion here.
     */
    const hasCopyAtNewName = (renamed: RemoteFile): boolean => {
        const seen = new Set<string>();
        for (let r: RemoteFile | undefined = renamed; r && !seen.has(r.id); r = remoteFiles.get(ownerOf.get(r.relPath)?.remoteId ?? "")) {
            if (!sameBytes(r, r.relPath)) return false;
            seen.add(r.id);
        }
        return true;
    };

    /**
     * Neither side has changed since a record that cannot be right (see
     * neverMatched). The checksums say whether the two are the same after
     * all. If they are not, nobody knows which of them holds the newer work,
     * so both are kept: under two names or, when last-write-wins sends the
     * later file from here, the other one in the server's version history.
     */
    const settleDoubt = (r: RemoteFile, localPath: string, local: LocalEntry): SyncAction | null => {
        // An edit in a pull pair used to be recorded like this. It is left as
        // it is, unread, until the server has a new version.
        if (pullMode && savedLater(local, r)) return null;
        const same = pushMode && local.size > RECHECK_MAX_BYTES ? undefined : checksumsMatch(r, localPath);
        if (same) return match(r, localPath);
        if (pushMode) return differs(r, localPath, local);
        if (same === undefined) return null;
        return conflictStrategy === "last-write-wins" && savedLater(local, r) ? uploadOver(r, localPath) : keepBoth(r, localPath, local);
    };

    /**
     * What to do about the bytes of one document: the server file `r`, its
     * copy at `localPath`, and the record of the last time the two were the
     * same. A record of another server file means that one was replaced by `r`:
     * a new version there. Null when there is nothing to transfer.
     */
    const planContent = (r: RemoteFile, localPath: string, local: LocalEntry, rec: SyncFileRecord): SyncAction | null => {
        const wasReplaced = r.id !== rec.remoteId;
        const rC = wasReplaced || remoteContentChanged(r, rec);
        const lC = localChanged(local, rec);
        const unsure = neverMatched(rec);
        if (!rC && !lC) return unsure ? settleDoubt(r, localPath, local) : null;

        if (pushMode) {
            if (rC && (lC || wasReplaced || local.size <= RECHECK_MAX_BYTES) && sameBytes(r, localPath)) return match(r, localPath);
            // An old copy is not newer than what the server has now, so it
            // never goes over it. One that was saved again is no edit, but
            // over a new version of the same file it goes up as before.
            const maybeOld = !lC || (wasReplaced && savedAgain(rec, localPath, local) !== false);
            return maybeOld ? differs(r, localPath, local) : uploadOver(r, localPath);
        }
        if (!rC) {
            // A pull uploads nothing: a file that was only touched counts as
            // unchanged, an edited one stays an edit until the server changes.
            const onlyTouched = pullMode && local.size <= RECHECK_MAX_BYTES && sameBytes(r, localPath);
            return onlyTouched ? match(r, localPath) : uploadOver(r, localPath);
        }
        if ((lC || unsure || wasReplaced) && sameBytes(r, localPath)) return match(r, localPath);
        const old = lC ? savedAgain(rec, localPath, local) : !unsure;
        if (old) return downloadOver(r, localPath, local);
        if (!wasReplaced) return resolveBothChanged(r, localPath, local, mode, conflictStrategy);
        // The edit was made in a file that is gone from the server. Its text is
        // in nobody's version history, so it is not dropped for the new file,
        // and only what is certainly a later edit goes over that one.
        const laterEdit = old === false && lC && !pullMode && conflictStrategy === "last-write-wins" && savedLater(local, r);
        return laterEdit ? uploadOver(r, localPath) : keepBoth(r, localPath, local);
    };

    /**
     * The server file that took the old name of a renamed one and has no
     * record. What is here under that name is the old copy, or an edit of it.
     */
    const newcomerFor = (rec: SyncFileRecord): RemoteFile | undefined => {
        const r = remoteFiles.get(rec.remoteId);
        if (!r || r.relPath === rec.localPath || !localFiles.has(rec.localPath)) return undefined;
        const holder = remoteByPath.get(rec.localPath);
        return holder && !isTracked(holder.id) ? holder : undefined;
    };
    // Or it is the newcomer itself: a run that was killed had fetched it, and
    // could not record it. Then the record is out of date. (So it is in a push
    // mode when the same text was uploaded again: nothing moves here, and the
    // copy belongs to the file that has its name.)
    for (const rec of Object.values(state.files)) {
        const newcomer = staleClaims.has(rec.remoteId) ? undefined : newcomerFor(rec);
        if (newcomer && (pushMode || localChanged(localFiles.get(rec.localPath)!, rec)) && sameBytes(newcomer, rec.localPath)) {
            staleClaims.add(rec.remoteId);
        }
    }

    // Tracked files the server renamed whose local file is still at the old path.
    const renamedThere = new Set<string>();

    // 1) Tracked records (state keyed by remoteId).
    for (const [remoteId, rec] of Object.entries(state.files)) {
        if (staleClaims.has(remoteId)) continue;
        const remote = remoteFiles.get(remoteId);
        const oldPath = rec.localPath;
        const local = localFiles.get(oldPath);
        processedRemoteIds.add(remoteId);

        // Missing from a scan or a listing that did not see everything: nobody
        // knows what became of it. (An ignored file is simply forgotten.)
        const unseenHere = !local && (input.localIncomplete || input.localUnseen?.(oldPath));
        const unseenThere = !remote && input.remoteIncomplete;
        if ((unseenHere || unseenThere) && !input.isExcluded?.(oldPath)) keepRecords.add(remoteId);

        const successor = remote ? undefined : remoteByPath.get(oldPath);
        if (successor && local) {
            processedPaths.add(oldPath);
            if (!isTracked(successor.id)) {
                // The tracked file is gone and another one has its name: it
                // was deleted and uploaded again, or saved over a mounted
                // drive, which writes a new file and moves it onto the name.
                // That is a new version of the same document, not a deletion.
                // Read as one, the local copy was deleted, and the next run
                // deleted the new file on the server as well.
                processedRemoteIds.add(successor.id);
                replaced.set(remoteId, oldPath);
                const content = planContent(successor, oldPath, local, rec);
                if (content) actions.push(content);
            } else if (sameBytes(successor, oldPath)) {
                // A file we track elsewhere was moved onto the name, and it is
                // what this copy holds: its own record takes the path below.
            } else if (pushMode) {
                keepRecords.add(remoteId);
                notices.push({ kind: "different-file", remoteId: successor.id, localPath: oldPath, remotePath: oldPath, notUploaded: true });
            } else if (localChanged(local, rec) || neverMatched(rec)) {
                // The name is taken there, so this work cannot go up. It stays
                // here, and the moved file's own notice names the two.
                keepRecords.add(remoteId);
            } else {
                actions.push({ kind: "delete-local", localPath: oldPath, remoteId, relPath: oldPath, expectLocal: stampOf(local) });
            }
            continue;
        }

        // The server moved the file into an ignored path (another member
        // renamed it to `x.dosya-upload`, moved it under `.git/`, or into a
        // folder this pair excludes). It is not gone: deleting the local copy
        // as if it were let anyone with write access remove a file from every
        // synced computer with a rename. Keep the local copy and say so. A
        // file whose LOCAL path became ignored too is left alone as before.
        const movedAway = !remote && !pushMode ? excludedRemote.get(remoteId) : undefined;
        if (movedAway && !input.isExcluded?.(oldPath)) {
            if (local) {
                keepRecords.add(remoteId);
                notices.push({ kind: "renamed-into-excluded", remoteId, localPath: oldPath, remotePath: movedAway.relPath });
                processedPaths.add(oldPath);
            }
            continue;
        }

        // Remote moved/renamed since last sync.
        if (remote && remote.relPath !== oldPath) {
            const newPath = remote.relPath;
            const occupied = localFiles.has(newPath);
            const hasCopy = occupied && hasCopyAtNewName(remote);
            // (A push mode leaves the file at its old path here, so a different
            // one at the new path is on its own: see step 2.)
            if (hasCopy || !local || !pushMode) processedPaths.add(newPath);
            if (hasCopy) {
                // The new path already holds the same bytes: nothing to
                // transfer. The copy left at the old path goes up again under
                // its name (step 2), unless another file has that name now. A
                // newcomer replaces it, like any file that takes the name of
                // another one. A push mode fetches nothing: there the old copy
                // stays, and keeps its record for as long as it is not on
                // dosya under its name. Without one it would count as new
                // work, and go over the next file that gets the name.
                matched.set(remoteId, newPath);
                const newcomer = newcomerFor(rec);
                if (local && (newcomer || pushMode)) replaced.set(remoteId, oldPath);
                if (local && newcomer) {
                    processedRemoteIds.add(newcomer.id);
                    processedPaths.add(oldPath);
                    const content = planContent(newcomer, oldPath, local, rec);
                    if (content) actions.push(content);
                }
            } else if (occupied && !pushMode) {
                // A different local file already sits at the new name. It is
                // not this record's file: pairing the two would let the next
                // server change overwrite it, a server delete remove it, and
                // a local edit to it upload into the renamed file. Touch
                // neither, keep the record where it was, and say so.
                keepRecords.add(remoteId);
                notices.push({ kind: "rename-target-occupied", remoteId, localPath: oldPath, remotePath: newPath });
                if (local) { processedPaths.add(oldPath); renamedThere.add(oldPath); }
            } else if (local) {
                // The content step is planned against the OLD local path and
                // the NEW remote path: transfers run before local moves, so a
                // download lands on the file before it moves, and an upload
                // reads it before it moves. The rename alone used to be the
                // whole plan, and a content change in the same window was
                // absorbed as "in sync".
                const content = planContent(remote, oldPath, local, rec);
                if (content) actions.push(content);
                // A keep-both conflict keeps the local edit at the old path and
                // pulls the server's version to the new one: nothing to move.
                if (content?.kind !== "conflict") actions.push({ kind: "move-local", fromPath: oldPath, toPath: newPath, remoteId });
                processedPaths.add(oldPath);
                renamedThere.add(oldPath);
            } else if (!occupied) {
                // local gone entirely - pull it back at the new path
                actions.push({ kind: "download-new", relPath: newPath, remoteId, localPath: newPath, size: remote.size });
            }
            continue;
        }

        if (remote && local) {
            const content = planContent(remote, oldPath, local, rec);
            if (content) actions.push(content);
            processedPaths.add(oldPath);
        } else if (remote && input.localUnseen?.(oldPath)) {
            // Present on disk but not scanned (too deep, too large, now a
            // symlink, on another filesystem): not deleted. Leave both sides.
        } else if (remote) {
            // Local deleted since last sync. A pull mode does not delete on
            // the server, and the server copy is its source of truth: put the
            // file back now rather than drop the record and only download it
            // as "new" on the next run. Not while the local scan is
            // incomplete: the file may only be unreadable, not gone.
            const pullBack = pullMode && !input.localIncomplete;
            if (remoteTouched(remote, rec) || pullBack || neverMatched(rec)) {
                actions.push({ kind: "download-new", relPath: oldPath, remoteId, localPath: oldPath, size: remote.size });
            } else {
                actions.push({ kind: "delete-remote", remoteId, relPath: oldPath });
            }
        } else if (local) {
            // Remote deleted since last sync - or withheld, which looks the
            // same from here. `remoteVanished` keeps that distinction from
            // being lost: the executor must not create the file's remote
            // folder chain, because doing so would rebuild a withheld subtree
            // as fresh, unrestricted folders. See SyncAction in ./types.
            const edited = localChanged(local, rec);
            if (edited || (neverMatched(rec) && !pushMode)) {
                actions.push({ kind: "upload-new", relPath: oldPath, localPath: oldPath, folderId: null, remoteId, remoteVanished: true });
            } else if (!pushMode) {
                actions.push({ kind: "delete-local", localPath: oldPath, remoteId, relPath: oldPath, expectLocal: stampOf(local) });
            } else if (!input.remoteIncomplete) {
                // A push mode does not delete locally, and the local copy is
                // its source of truth: upload it again now. Dropping the
                // record instead only uploaded it on the next run, as an
                // untracked new file - the same upload, one run late. Not
                // from a truncated listing, where "missing" proves nothing.
                actions.push({ kind: "upload-new", relPath: oldPath, localPath: oldPath, folderId: null, remoteId });
            }
            processedPaths.add(oldPath);
        }
        // !remote && !local: both gone - nothing to do.
    }

    // 2) Untracked local files.
    for (const [rel, entry] of localFiles) {
        if (processedPaths.has(rel)) continue;
        const remoteHere = remoteByPath.get(rel);
        if (!remoteHere) {
            actions.push({ kind: "upload-new", relPath: rel, localPath: rel, folderId: null });
        } else if (!processedRemoteIds.has(remoteHere.id)) {
            // Both sides introduced a file at the same path - treat as a
            // conflict, unless they are the same bytes.
            processedRemoteIds.add(remoteHere.id);
            if (sameBytes(remoteHere, rel)) matched.set(remoteHere.id, rel);
            // A pull has no newer side to choose, and the file here is in
            // nobody's version history.
            else if (pullMode) actions.push({ ...downloadOver(remoteHere, rel, entry), neverCompared: true });
            else actions.push(resolveBothChanged(remoteHere, rel, entry, mode, conflictStrategy));
        } else if (!sameBytes(remoteHere, rel)) {
            // A push mode: the name went to a file whose copy here has another
            // one. Uploaded under it, this file would become a version of that.
            notices.push({ kind: "different-file", remoteId: remoteHere.id, localPath: rel, remotePath: rel, notUploaded: true });
        }
    }

    // 3) Untracked remote files.
    const vacated = new Set<string>(); // local paths this run moves a file away from
    for (const a of actions) {
        if (!allowedInMode(a.kind, mode)) continue;
        if (a.kind === "move-local") vacated.add(a.fromPath);
        else if (a.kind === "conflict" && a.localPath) vacated.add(a.localPath);
    }
    for (const r of remoteFiles.values()) {
        if (processedRemoteIds.has(r.id) || remoteByPath.get(r.relPath) !== r) continue;
        const taken = localFiles.has(r.relPath);
        if (!taken || vacated.has(r.relPath)) {
            actions.push({
                kind: "download-new", relPath: r.relPath, remoteId: r.id, localPath: r.relPath, size: r.size,
                ...(taken ? { afterMoves: true as const } : {}),
            });
        } else if (renamedThere.has(r.relPath)) {
            // The local file here is one the server renamed, and it stays
            // where it is. This server file is another one that took the old
            // name: it was never compared with the file here, so it is not
            // recorded, and the run says that it is not synced.
            if (pushMode) diverged.push({ remoteId: r.id, relPath: r.relPath, underOldName: true });
            else notices.push({ kind: "different-file", remoteId: r.id, localPath: r.relPath, remotePath: r.relPath });
        }
    }

    // 4) Mode gating.
    const gated = actions.filter(a => allowedInMode(a.kind, mode));
    const localEdits = pullMode ? actions.flatMap(a => (a.kind === "upload-update" ? [a.localPath] : [])).sort() : [];

    // 5) Deletion safety valve - never let a transient read failure or a
    //    suspicious mass-delete wipe a side.
    const refused = input.refusedDeletions ?? new Set<string>();
    const isDelete = (a: SyncAction): a is ReconcilePlan["heldBack"][number] =>
        a.kind === "delete-local" || (a.kind === "delete-remote" && !refused.has(a.relPath));
    const deletes = gated.filter(isDelete);
    const plan = { matched, compare, replaced, staleClaims, diverged, keepRecords: [...keepRecords], notices, localEdits };
    const holdReason: HoldReason | null = deletes.length === 0 ? null
        : input.localIncomplete ? "local-incomplete"
        : input.remoteIncomplete ? "remote-incomplete"
        : input.deletionsBefore !== undefined && deletionKey(deletes) !== input.deletionsBefore ? "still-changing"
        : !input.allowMassDelete && looksLikeMassDelete() ? "mass-delete"
        : null;
    const [doing, heldBack] = holdReason ? [gated.filter(a => !isDelete(a)), deletes] : [gated, []];
    return { ...plan, actions: doing, heldBack, holdReason };

    function looksLikeMassDelete(): boolean {
        const renamed = input.renamedButRefused ?? 0;
        // Files this pair ignores now are absent on both sides, and are not
        // part of it any more.
        const records = Object.values(state.files).filter(rec => !staleClaims.has(rec.remoteId)
            && !(refused.has(rec.localPath) && !localFiles.has(rec.localPath) && remoteFiles.has(rec.remoteId))
            && (localFiles.has(rec.localPath) || remoteFiles.has(rec.remoteId) || !input.isExcluded?.(rec.localPath)));
        // Every tracked file gone from one side is held whatever the count: an
        // emptied sync root (a stale mount point, an unmounted disk, a folder
        // swapped out from under the pair) looks exactly like that, and a small
        // pair slipped under the count thresholds below and had all its files
        // deleted on the other side.
        const sideEmptied = records.length >= 2 && (
            records.every(rec => !localFiles.has(rec.localPath))
            || (renamed === 0 && records.every(rec => !remoteFiles.has(rec.remoteId) && !replaced.has(rec.remoteId)))
        );
        const total = records.length + renamed;
        return sideEmptied || (total > 10 && deletes.length > 5 && deletes.length > total * 0.5);
    }
}
