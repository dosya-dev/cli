/** Shared types for the sync engine. */

export type SyncMode = "two-way" | "push" | "push-safe" | "pull" | "pull-safe";
export type ConflictStrategy = "last-write-wins" | "keep-both";

export interface SyncPair {
    id: string;
    local: string;
    remoteWorkspaceId: string;
    remoteFolderId: string | null;
    syncMode: SyncMode;
    conflictStrategy: ConflictStrategy;
    excludes: string[];
    pollIntervalMs: number;
    /** Stay on the root's filesystem (skip mounts + pseudo-fs). For disk backups. */
    oneFileSystem?: boolean;
    /**
     * Also write paths from the server that can run code or grant access
     * (.ssh/, .vscode/, shell rc files, ...). Off unless the pair was added
     * with --allow-sensitive or switched with `dosya sync allow-sensitive`;
     * see ./sensitive-sync.ts.
     */
    allowSensitive?: boolean;
}

export interface SyncConfig {
    pairs: SyncPair[];
}

/**
 * One file as of the last successful sync - the third input to the diff. It
 * says that the local file and the server file held the same bytes; buildRecords
 * in ./engine.ts is the only place that makes one, and names the rule for it.
 */
export interface SyncFileRecord {
    remoteId: string;
    remoteName: string;
    remoteFolderId: string | null;
    remoteSize: number;
    remoteUpdatedAt: number;
    remoteVersion: number;
    localPath: string;
    localSize: number;
    localMtimeMs: number;
    syncedAt: number;
    /**
     * The two sizes are not the same, but the bytes are: the server has a
     * wrong size on record for this file, and the checksums were compared.
     */
    sizesMayDiffer?: true;
    /**
     * SHA-256 of the bytes both sides held, once it is known: it tells an edit
     * from a file that was only saved again. Absent in records of earlier
     * versions, and where the server has no checksum.
     */
    sha256?: string;
}

/** A local file at one moment: enough to tell later whether it changed. */
export interface LocalStamp {
    size: number;
    mtimeMs: number;
}

/**
 * A 403 the server gave for one path. Kept in state so the action is not
 * planned again every cycle (see ./permanent.ts). `local` is the file's
 * identity when it was refused; a different size or mtime is a new request
 * and lifts the record. Null when the action needed no local file.
 */
export interface PermanentFailure {
    action: string;
    message: string;
    failedAt: number;
    local: { size: number; mtimeMs: number } | null;
}

/**
 * A write to a sensitive local path that sync refused (see
 * ./sensitive-sync.ts), with the server file's identity at the time. It is
 * reported once; later versions of the server file are only listed as skipped.
 */
export interface SensitiveRefusal {
    /** The root-relative local path that was not written. */
    path: string;
    reason: string;
    remoteUpdatedAt: number;
    remoteSize: number;
    remoteVersion: number;
    refusedAt: number;
    /** The local file at `path` was held back too, and reported. */
    uploadHeld?: true;
    /** Nothing is refused right now: kept so that the next version is not reported as new. */
    settled?: true;
    /** The local file when its edit was not sent. Saving the same bytes again is no newer edit. */
    local?: LocalStamp & { sha256: string };
}

export interface SyncPairState {
    pairId: string;
    lastFullSyncAt: number;
    files: Record<string, SyncFileRecord>;   // keyed by remoteId
    /** Records of files an ignore rule covers now, keyed by remoteId (see ./ignored-records.ts). */
    ignored?: Record<string, SyncFileRecord>;
    /**
     * The folders of the listing, keyed by relPath; empty in state from
     * earlier versions. `newSince` is set for a while on a folder that
     * appeared after the pair's first run (see ./sensitive-renames.ts).
     */
    folders: Record<string, { remoteId: string; newSince?: number }>;
    permanentFailures: Record<string, PermanentFailure>;   // keyed by relPath
    /** Keyed by remoteId. Absent in state written before 2026-12-12. */
    sensitiveRefusals?: Record<string, SensitiveRefusal>;
}

/** A remote file, path-resolved relative to the pair's remote root. */
export interface RemoteFile {
    id: string;
    name: string;
    folderId: string | null;
    size: number;
    updatedAt: number;
    version: number;
    relPath: string;
    /** SHA-256 of the current bytes, when the listing was asked for hashes and the server has one. */
    contentHash?: string;
    /**
     * No hash yet, but the server says one is on its way (the bytes landed
     * recently and are still being hashed). Absent from servers that predate
     * the field, and for a file that will not be hashed soon.
     */
    hashPending?: boolean;
}

/**
 * Live progress events emitted during a cycle so the CLI can show what a long
 * `sync run` is doing (a big first push of thousands of files can take minutes).
 * All handlers are best-effort - never let a reporter throw abort a transfer.
 */
export type SyncProgress =
    | { kind: "scan" }
    | { kind: "snapshot" }
    | { kind: "plan"; uploads: number; downloads: number; deletes: number }
    | { kind: "upload"; done: number; total: number; bytes: number; totalBytes: number }
    | { kind: "download"; done: number; total: number; bytes: number; totalBytes: number }
    | { kind: "finalize" };

export type SyncProgressFn = (ev: SyncProgress) => void;

export type SyncAction =
    /**
     * `remoteVanished` marks an upload-new that is NOT a new local file: the
     * file was tracked, and its remote record disappeared from the snapshot.
     * That happens both when the file is really deleted and when access to it
     * is withdrawn (a hidden, permission-restricted or locked subtree simply
     * stops being listed), and the two are indistinguishable from here. The
     * executor refuses to CREATE missing remote folders for these - see the
     * guard in applyActions - so an upload can never rebuild a withheld
     * subtree as fresh, unrestricted folders. `remoteId` carries the id that
     * vanished, so the engine can keep the file tracked.
     */
    | { kind: "upload-new" | "upload-update"; relPath: string; localPath: string; folderId: string | null; remoteId?: string; remoteVanished?: true }
    /**
     * `expectLocal` (download-update only) is the local file the planner saw
     * at `localPath`. If the file on disk no longer matches it when the
     * download runs, it is not the file the plan was made for: the executor
     * keeps it as a conflicted copy instead of writing over it.
     *
     * `neverCompared` (download-update only) is a file that was here before
     * the pair saw it. Once the server's bytes are here, the two are compared,
     * and a different one is kept as a conflicted copy.
     *
     * `afterMoves` (download-new only) marks a path that another local file
     * still has and this run moves away: the download waits for the moves.
     */
    | { kind: "download-new" | "download-update"; relPath: string; remoteId: string; localPath: string; size?: number; expectLocal?: LocalStamp; neverCompared?: true; afterMoves?: true }
    /**
     * `expectLocal` is the local file the planner decided to delete.
     * Deletions run last, after every transfer: a file edited in between no
     * longer matches it and is kept.
     */
    | { kind: "delete-local"; localPath: string; remoteId: string; relPath: string; expectLocal?: LocalStamp }
    | { kind: "delete-remote"; remoteId: string; relPath: string }
    | { kind: "move-local"; fromPath: string; toPath: string; remoteId: string }
    /**
     * `localPath` is set when the local copy to preserve is not at `relPath`:
     * a file renamed on the server while it was edited locally keeps the
     * edit as a conflicted copy at its old path, and the server's version is
     * pulled to the new one.
     */
    | { kind: "conflict"; relPath: string; remoteId: string; localMtimeMs: number; remoteUpdatedAt: number; remoteSize?: number; localPath?: string };
