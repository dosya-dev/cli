/**
 * Renamed folders and the sensitive files in them (see ./sensitive-sync.ts).
 *
 * A vault keeps its plugins and a project its `.vscode` when the folder around
 * them is renamed on the server, or renamed on another computer. The names of
 * the files do not tell that from one `.vscode` taken out of a sample and put
 * into a project people trust: both read `old/.vscode` to `work/.vscode`. What
 * tells them apart is the folder around the place. It is the same one on the
 * server, or it was not there when the pair ran last, so that nothing in it is
 * trusted yet. Every other move is refused.
 */
import { join } from "path";
import { nowUnix } from "@dosya-dev/shared";
import type { FolderNode } from "../resolver";
import { sha256File } from "./hash";
import { makePathOf } from "./remote";
import { sensitiveTail } from "./sensitive-path";
import { folderMoveJudge, nameJudge } from "./sensitive-sync";
import type { RemoteFile, SyncAction, SyncFileRecord, SyncPairState } from "./types";

/**
 * How long a folder counts as new. The upload of a renamed folder and the
 * deletion of the old one can reach this computer in different runs.
 */
const NEW_FOR_SECONDS = 7 * 24 * 60 * 60;
/** Stands for the pair's own folder, which has no path in it and may have no id. */
const PAIR_FOLDER = "";
/** Most places looked at for one renamed folder, and most of its files looked for in each. */
const MAX_PLACES = 50;
const MAX_SAMPLES = 20;

type KnownFolders = SyncPairState["folders"];

export interface FolderMoves {
    /** Whether the sensitive file at `from` only goes along when it follows the server file to its path. */
    mayFollow(from: string, to: RemoteFile): boolean;
    /** The path of the folder around the sensitive place of `r` when that folder is new here, or null. */
    newPlace(r: RemoteFile): string | null;
    /** What the next run needs to know about the folders. `staying` are local paths that did not follow yet. */
    remember(staying: Iterable<string>): KnownFolders;
}

const nfc = (path: string) => path.normalize("NFC");
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
/** The last `n` names of a path, and what is before them. */
const tailOf = (path: string, n: number) => nfc(path.split("/").slice(-n).join("/"));
const headOf = (path: string, n: number) => path.split("/").slice(0, -n).join("/");

function* foldersAbove(path: string): Generator<string> {
    for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) yield dir;
}

export function folderMoves(c: {
    root: string;
    rootFolderId: string | null;
    state: SyncPairState;
    folders: FolderNode[];
    /** Part of the listing is missing: a folder that is not in it may still be there. */
    truncated: boolean;
}): FolderMoves {
    const { state, rootFolderId } = c;
    const follows = folderMoveJudge(c.root);
    const now = nowUnix();
    const byId = new Map(c.folders.map(f => [f.id, f]));
    const pathOf = makePathOf(c.folders, rootFolderId);
    const known = new Map(Object.entries(state.folders));
    if (known.size === 0) {
        // Written by an earlier version. An ordinary file always followed its
        // folder, so its record says which one was at that path.
        const judge = nameJudge(c.root);
        for (const rec of Object.values(state.files)) {
            const dir = nfc(parentOf(rec.localPath));
            if (dir && rec.remoteFolderId && !known.has(dir) && judge(rec.localPath) === null) known.set(dir, { remoteId: rec.remoteFolderId });
        }
    }
    const before = new Map([...known.values()].map(f => [f.remoteId, f]));
    const withFiles = new Set<string>();
    for (const rec of Object.values(state.files)) for (const dir of foldersAbove(nfc(rec.localPath))) withFiles.add(dir);

    /** The folders that are new here, and since when. */
    const fresh = new Map<string, number>();
    for (const { id } of c.folders) {
        const path = pathOf(id);
        const old = before.get(id);
        const since = old ? old.newSince
            : state.lastFullSyncAt > 0 && path && !withFiles.has(nfc(path)) ? now
            : undefined;
        if (since !== undefined && now - since < NEW_FOR_SECONDS) fresh.set(id, since);
    }

    /** The folder `up` levels above the file. */
    const holder = (r: RemoteFile, up: number): string | null => {
        let id = r.folderId;
        for (; up > 0 && id !== null && id !== rootFolderId; up--) id = byId.get(id)?.parent_id ?? null;
        if (up > 0) return null;
        return id === rootFolderId ? PAIR_FOLDER : id;
    };

    return {
        mayFollow(from, r) {
            const tail = sensitiveTail(r.relPath);
            if (!tail || !follows(from, r.relPath)) return false;
            const around = holder(r, tail.length - 1);
            const old = headOf(from, tail.length);
            if (around === null) return false;
            return fresh.has(around) || around === (old === "" ? PAIR_FOLDER : known.get(nfc(old))?.remoteId);
        },
        newPlace(r) {
            const tail = sensitiveTail(r.relPath);
            const around = tail && holder(r, tail.length - 1);
            return around && fresh.has(around) ? headOf(r.relPath, tail.length) : null;
        },
        remember(staying) {
            const out = new Map<string, KnownFolders[string]>(c.truncated ? known : []);
            const listed = new Set<string>();
            for (const { id } of c.folders) {
                const path = nfc(pathOf(id) ?? "");
                if (!path || listed.has(path)) continue;
                listed.add(path);
                const newSince = fresh.get(id);
                out.set(path, { remoteId: id, ...(newSince === undefined ? {} : { newSince }) });
            }
            // A move that failed is tried again, and is judged by the folder
            // the file still lies in.
            for (const path of staying) {
                for (const dir of foldersAbove(nfc(path))) {
                    const was = known.get(dir);
                    if (was && !out.has(dir)) out.set(dir, was);
                }
            }
            return Object.fromEntries(out);
        },
    };
}

/** Sensitive files that arrived in a new folder, to be found by their names from the sensitive one on. */
class Arrivals {
    private readonly byTail = new Map<string, RemoteFile[]>();
    private readonly lengths: number[];
    constructor(files: RemoteFile[]) {
        // Two vaults can hold the same plugin: the one uploaded last is the renamed one.
        for (const r of [...files].sort((a, b) => b.updatedAt - a.updatedAt)) {
            const tail = sensitiveTail(r.relPath)!.join("/");
            const list = this.byTail.get(tail);
            if (list) list.push(r);
            else this.byTail.set(tail, [r]);
        }
        this.lengths = [...new Set([...this.byTail.keys()].map(t => t.split("/").length))].sort((a, b) => b - a);
    }
    /** The arrivals that can be `path`, and how many of its names they share. */
    for(path: string): { list: RemoteFile[]; tail: string; n: number } | null {
        for (const n of this.lengths) {
            const tail = tailOf(path, n);
            const list = this.byTail.get(tail);
            if (list && list.length > 0) return { list, tail, n };
        }
        return null;
    }
}

/**
 * How many tracked files are gone from the server and came back in a new
 * folder, where they were refused (see followRenames). The deletion hold
 * counts the new ones as part of the folder, as it does for every other file.
 * Otherwise a vault that is renamed on another computer reads as more than
 * half deleted, and stays in both places.
 */
export function countRenamedElsewhere(moves: FolderMoves, state: SyncPairState, remote: Map<string, RemoteFile>): number {
    const refused = Object.keys(state.sensitiveRefusals ?? {}).flatMap(id => (state.files[id] ? [] : remote.get(id) ?? []));
    const arrivals = new Arrivals(refused.filter(r => moves.newPlace(r) !== null));
    let n = 0;
    for (const rec of Object.values(state.files)) {
        if (remote.has(rec.remoteId)) continue;
        const list = arrivals.for(rec.localPath)?.list ?? [];
        // One that is no place to go for this file is none for any other.
        while (list.length > 0) if (moves.mayFollow(rec.localPath, list.shift()!)) { n++; break; }
    }
    return n;
}

type Delete = Extract<SyncAction, { kind: "delete-local" }>;

/**
 * A folder renamed on another computer arrives as new files and the deletion
 * of the old ones. For a sensitive file that is a deletion here and a refusal
 * of the new one, and nothing would be left. So the file here moves along, as
 * it does when the server renames the folder:
 *
 * - with the same bytes on both sides it is in sync at its new path: `matched`
 *   gets the new file with the path its bytes were found at;
 * - with other bytes there, and nothing left of the old folder on the server,
 *   it moves as it is and only the new content is refused. `records` gets a
 *   record for the new file that says so.
 *
 * What cannot be told yet is not deleted, and the next run looks again: a file
 * that cannot be read (`keepRecords` and `unreadable` get it), and one the
 * server is still hashing (`keepRecords`).
 */
export async function followRenames(actions: SyncAction[], c: {
    root: string;
    moves: FolderMoves;
    remote: Map<string, RemoteFile>;
    records: Record<string, SyncFileRecord>;
    matched: Map<string, string>;
    keepRecords: string[];
    unreadable: string[];
}): Promise<SyncAction[]> {
    const deleted = actions.filter((a): a is Delete => a.kind === "delete-local");
    if (deleted.length === 0) return actions;
    const judge = nameJudge(c.root);
    const arrived = actions.flatMap(a => {
        const r = a.kind === "download-new" && !a.afterMoves && !c.records[a.remoteId] ? c.remote.get(a.remoteId) : undefined;
        return r && judge(r.relPath) !== null && c.moves.newPlace(r) !== null ? [r] : [];
    });
    if (arrived.length === 0) return actions;

    const arrivals = new Arrivals(arrived);
    const sameBytes = new Map<string, RemoteFile[]>();
    const bytesKey = (tail: string, size: number, sha256: string) => `${tail}\0${size}\0${sha256}`;
    for (const r of [...arrived].sort((a, b) => b.updatedAt - a.updatedAt)) {
        if (!r.contentHash) continue;
        const key = bytesKey(sensitiveTail(r.relPath)!.join("/"), r.size, r.contentHash);
        const list = sameBytes.get(key);
        if (list) list.push(r);
        else sameBytes.set(key, [r]);
    }
    const goals = destinations(deleted, arrived, c.remote, c.moves);
    const taken = new Set<string>();
    /** What is done in place of a deletion, and of a download. */
    const instead = new Map<SyncAction, SyncAction[]>();
    const fetch = new Map<string, SyncAction[]>();

    const changed: { a: Delete; r: RemoteFile }[] = [];
    for (const a of deleted) {
        const found = arrivals.for(a.localPath);
        if (!found) continue;
        const sha256 = await sha256File(join(c.root, a.localPath)).catch(() => null);
        if (sha256 === null) {
            instead.set(a, []);
            c.keepRecords.push(a.remoteId);
            c.unreadable.push(a.localPath);
            continue;
        }
        const old = headOf(a.localPath, found.n);
        const goal = goals.of(old, found);
        const same = (sameBytes.get(bytesKey(found.tail, a.expectLocal?.size ?? -1, sha256)) ?? []).filter(r => !taken.has(r.id));
        // The same bytes in a folder that fits less well belong to another
        // vault. In one that fits as well they say which of the two it is.
        const now = goal && same.includes(goal) ? goal
            : same.find(r => !goal || taken.has(goal.id) || goals.score(old, r) >= goals.score(old, goal));
        if (now && c.moves.mayFollow(a.localPath, now)) {
            taken.add(now.id);
            c.matched.set(now.id, a.localPath);
            fetch.set(now.id, []);
            instead.set(a, [{ kind: "move-local", fromPath: a.localPath, toPath: now.relPath, remoteId: now.id }]);
        } else if (goal) {
            changed.push({ a, r: goal });
        }
    }

    const left = changed.length > 0 ? filesBelow(c.remote) : new Map<string, number>();
    const below = (dir: string) => left.get(nfc(dir)) ?? 0;
    for (const { a, r } of changed) {
        if (taken.has(r.id) || !c.moves.mayFollow(a.localPath, r)) continue;
        if (r.hashPending && r.size === a.expectLocal?.size) {
            taken.add(r.id);
            c.keepRecords.push(a.remoteId);
            instead.set(a, []);
            fetch.set(r.id, []);
            continue;
        }
        // Only when the folder is gone was it renamed. In a folder that is
        // still there, this one file was deleted.
        const n = sensitiveTail(r.relPath)!.length;
        const [old, place] = [headOf(a.localPath, n), headOf(r.relPath, n)];
        const inside = old === "" || nfc(place).startsWith(`${nfc(old)}/`);
        if (below(old) - (inside ? below(place) : 0) > 0) continue;
        taken.add(r.id);
        c.records[r.id] = { ...c.records[a.remoteId], remoteId: r.id, remoteName: r.name, remoteFolderId: r.folderId, remoteVersion: 0, remoteUpdatedAt: 0 };
        instead.set(a, [{ kind: "move-local", fromPath: a.localPath, toPath: r.relPath, remoteId: r.id }]);
        fetch.set(r.id, [{ kind: "download-update", relPath: r.relPath, remoteId: r.id, localPath: a.localPath, size: r.size, ...(a.expectLocal ? { expectLocal: a.expectLocal } : {}) }]);
    }
    return actions.flatMap(a => instead.get(a) ?? (a.kind === "download-new" ? fetch.get(a.remoteId) : undefined) ?? [a]);
}

/** How many server files are below each folder. */
function filesBelow(remote: Map<string, RemoteFile>): Map<string, number> {
    const n = new Map<string, number>([["", remote.size]]);
    for (const r of remote.values()) for (const dir of foldersAbove(nfc(r.relPath))) n.set(dir, (n.get(dir) ?? 0) + 1);
    return n;
}

/**
 * Which new folder a deleted one became. With more than one that has the file,
 * it is the one that has most of the folder's other files, at the same place
 * and of the same size, and of equal ones the one uploaded last.
 */
function destinations(deleted: Delete[], arrived: RemoteFile[], remote: Map<string, RemoteFile>, moves: FolderMoves) {
    const sizes = new Map([...remote.values()].map(r => [nfc(r.relPath), r.size]));
    const byPath = new Map(arrived.map(r => [nfc(r.relPath), r]));
    const samples = new Map<string, Delete[]>();
    for (const a of deleted) {
        for (const dir of [...foldersAbove(a.localPath), ""]) {
            const list = samples.get(dir);
            if (!list) samples.set(dir, [a]);
            else if (list.length < MAX_SAMPLES) list.push(a);
        }
    }
    const scores = new Map<string, number>();
    /** How many files of the deleted folder `old` are in the new folder around `r`. */
    const score = (old: string, r: RemoteFile): number => {
        const place = moves.newPlace(r);
        if (place === null) return -1;
        const key = `${old}\0${place}`;
        let n = scores.get(key);
        if (n === undefined) {
            const from = old === "" ? 0 : old.length + 1;
            n = (samples.get(old) ?? []).filter(a => sizes.get(nfc(`${place}/${a.localPath.slice(from)}`)) === a.expectLocal?.size).length;
            scores.set(key, n);
        }
        return n;
    };
    const chosen = new Map<string, string>();
    const of = (old: string, { list, tail }: { list: RemoteFile[]; tail: string }): RemoteFile | undefined => {
        const place = chosen.get(old);
        if (place !== undefined) return byPath.get(nfc(`${place}/${tail}`));
        let best: RemoteFile | undefined;
        for (const r of list.slice(0, MAX_PLACES)) if (!best || score(old, r) > score(old, best)) best = r;
        if (best) chosen.set(old, moves.newPlace(best)!);
        return best;
    };
    return { of, score };
}
