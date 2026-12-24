/**
 * Whether a sensitive file was edited here, for the files whose version on the
 * server is refused (see ./sensitive-sync.ts).
 *
 * The two sides of such a file can stay different for months, and in that time
 * apps save it again and again without changing it: a new time, the same
 * bytes. Going by the time alone, those old bytes read as the later edit and
 * replaced what somebody had changed on another computer. So the bytes decide.
 */
import { join } from "path";
import { nameJudge } from "./sensitive-sync";
import type { LocalStamp, RemoteFile, SensitiveRefusal, SyncAction, SyncFileRecord } from "./types";

export interface LocalEdit {
    /**
     * `saved-again`: the bytes both sides had before. `held`: an edit that was
     * held back earlier and has not changed since, or a file nobody can say
     * it of. `edited`: anything else.
     */
    kind: "saved-again" | "held" | "edited";
    /** The local file as it is now, unless it only was saved again. */
    local?: LocalStamp & { sha256: string };
}

/**
 * Look at every sensitive file that changed on the server and has another time
 * or size here than at the last sync. `records` are brought up to date: a file
 * that was only saved again gets its new time, and one that is unchanged gets
 * its checksum while it still has the bytes both sides had.
 */
export async function findEdits(actions: SyncAction[], c: {
    root: string;
    local: ReadonlyMap<string, LocalStamp>;
    remote: Map<string, RemoteFile>;
    records: Record<string, SyncFileRecord>;
    refusals: Record<string, SensitiveRefusal>;
    read: (full: string, scanned: LocalStamp) => Promise<string | undefined>;
}): Promise<Map<string, LocalEdit>> {
    const edits = new Map<string, LocalEdit>();
    const judge = nameJudge(c.root);
    /** The records of files that were replaced on the server, by path. */
    let replaced: Map<string, SyncFileRecord> | undefined;
    for (const a of actions) {
        if ((a.kind !== "upload-update" && a.kind !== "download-update" && a.kind !== "conflict") || !a.remoteId) continue;
        const r = c.remote.get(a.remoteId);
        const path = a.localPath ?? a.relPath;
        if (!r || (judge(a.relPath) === null && judge(path) === null)) continue;
        replaced ??= new Map(Object.values(c.records).filter(rec => !c.remote.has(rec.remoteId)).map(rec => [rec.localPath, rec]));
        const base = c.records[r.id] ?? replaced.get(path);
        const now = c.local.get(path);
        // Two different sizes in a record: nobody ever compared the two files.
        if (!base || !now || (base.localSize !== base.remoteSize && !base.sizesMayDiffer)) continue;
        const changedThere = base.remoteId !== r.id || base.remoteVersion !== r.version || base.remoteSize !== r.size;
        if (!changedThere && a.kind !== "conflict") continue;

        const touched = now.size !== base.localSize || now.mtimeMs !== base.localMtimeMs;
        if (!touched && base.sha256) continue;
        const earlier = c.refusals[r.id]?.local ?? c.refusals[base.remoteId]?.local;
        const stamp = { size: now.size, mtimeMs: now.mtimeMs };
        const sha256 = earlier && earlier.size === stamp.size && earlier.mtimeMs === stamp.mtimeMs
            ? earlier.sha256
            : await c.read(join(c.root, path), stamp);
        if (!touched) {
            if (sha256) c.records[base.remoteId] = { ...base, sha256 };
            continue;
        }
        if (sha256 === undefined) { edits.set(r.id, { kind: "held" }); continue; }
        if (sha256 === base.sha256) {
            c.records[base.remoteId] = { ...base, localSize: now.size, localMtimeMs: now.mtimeMs };
            edits.set(r.id, { kind: "saved-again" });
            continue;
        }
        const local = { ...stamp, sha256 };
        const unknown = !base.sha256 && !earlier && now.size === base.localSize;
        edits.set(r.id, { kind: unknown || earlier?.sha256 === sha256 ? "held" : "edited", local });
    }
    return edits;
}

/**
 * Keep the checksum of the bytes both sides hold with each record, as long as
 * the server still lists that version.
 */
export function rememberBytes(files: Record<string, SyncFileRecord>, remote: Map<string, RemoteFile>): void {
    for (const [id, rec] of Object.entries(files)) {
        const r = remote.get(id);
        if (rec.sha256 || !r?.contentHash || r.version !== rec.remoteVersion || r.size !== rec.remoteSize) continue;
        if (rec.localSize !== rec.remoteSize && !rec.sizesMayDiffer) continue;
        files[id] = { ...rec, sha256: r.contentHash };
    }
}
