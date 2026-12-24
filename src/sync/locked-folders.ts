/**
 * Folders that are locked on dosya.
 *
 * The listing leaves a locked folder out with everything it holds, and names it
 * in `withheld_folder_ids` (ids only). Without looking at that list its files
 * read as deleted: a two-way pair deleted the copies here, and a push pair
 * uploaded them into a second folder of that name, without the lock. They are
 * not gone, only not to be synced now. So they are left out of the plan on both
 * sides, and their records are kept for the time after the lock.
 */
import type { LocalEntry } from "./scan";
import type { FolderNode, Resolver } from "../resolver";
import { makePathOf } from "./remote";
import type { RemoteFile, SyncPairState } from "./types";

/** What a run says about locked folders. */
export interface LockedReport {
    /** Their paths; "" is the synced folder itself. */
    folders: string[];
    /** Files here that were added, changed or deleted in them and wait for the end of the lock. */
    waiting: number;
}

export interface LockedFolders extends LockedReport {
    /** Whether the file of this record, or an untracked local path, is left out. */
    covers(localPath: string): boolean;
    /** Ids of the records that are left out and stay as they are. */
    records: Set<string>;
    /** What is known about these folders and has to be remembered: the listing does not say it now. */
    known: SyncPairState["folders"];
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * Where the locked folders of a listing are below `rootFolderId`: "" is that
 * folder itself, and one that cannot be placed goes by its id. The listing
 * gives ids only, the folder tree has their names.
 */
export async function lockedPaths(resolver: Resolver, workspaceId: string, withheld: string[], rootFolderId: string | null): Promise<string[]> {
    if (withheld.length === 0) return [];
    if (rootFolderId !== null && withheld.includes(rootFolderId)) return [""];
    const { byId } = await resolver.tree(workspaceId);
    const pathOf = makePathOf([...byId.values()], rootFolderId);
    // One with a name but no path below this folder lies elsewhere.
    return withheld.flatMap(id => pathOf(id) ?? (byId.has(id) ? [] : id));
}

/** Null when nothing is locked, which is nearly always. */
export function findLockedFolders(c: {
    withheld: string[];
    rootFolderId: string | null;
    state: SyncPairState;
    local: Map<string, LocalEntry>;
    remote: Map<string, RemoteFile>;
    folders: FolderNode[];
    /** How this disk compares names. */
    fold: (path: string) => string;
}): LockedFolders | null {
    if (c.withheld.length === 0) return null;
    const { state, fold } = c;
    const ids = new Set(c.withheld);
    const everything = c.rootFolderId !== null && ids.has(c.rootFolderId);

    // Where they are here: by what earlier runs noted, and by the records of
    // their files (all there is in a state written by an earlier version).
    const places = new Map<string, string>(); // folded path -> path
    const placed = new Set<string>();
    const place = (id: string, path: string) => {
        if (!ids.has(id) || path === "") return;
        placed.add(id);
        if (!places.has(fold(path))) places.set(fold(path), path);
    };
    for (const [path, f] of Object.entries(state.folders)) place(f.remoteId, path);
    for (const rec of Object.values(state.files)) {
        if (rec.remoteFolderId !== null && !c.remote.has(rec.remoteId)) place(rec.remoteFolderId, parentOf(rec.localPath));
    }
    const under = (path: string): boolean => {
        if (everything) return true;
        for (let p = fold(path); p !== ""; p = parentOf(p)) if (places.has(p)) return true;
        return false;
    };

    // A file that is in the listing was moved out of the folder: it is planned
    // like any other, and so is its copy here.
    const listed = new Set(c.folders.map(f => f.id));
    const allPlaced = c.withheld.every(id => placed.has(id));
    const records = new Set<string>();
    const elsewhere = new Set<string>();
    const kept = new Map<string, string>(); // folded local path -> id
    for (const [id, rec] of Object.entries(state.files)) {
        if (c.remote.has(id)) { elsewhere.add(fold(rec.localPath)); continue; }
        // The folder of this file is gone from the listing, and there is a
        // locked one whose place is not known: it may well be the same.
        const unsure = !allPlaced && rec.remoteFolderId !== null && rec.remoteFolderId !== c.rootFolderId && !listed.has(rec.remoteFolderId);
        if (!under(rec.localPath) && !unsure) continue;
        records.add(id);
        kept.set(fold(rec.localPath), id);
    }
    const covers = (path: string) => kept.has(fold(path)) || (under(path) && !elsewhere.has(fold(path)));

    let waiting = 0;
    const seen = new Set<string>();
    for (const [path, entry] of c.local) {
        if (entry.isDir || !covers(path)) continue;
        const id = kept.get(fold(path));
        if (id === undefined) { waiting++; continue; }
        seen.add(id);
        const rec = state.files[id];
        if (entry.size !== rec.localSize || entry.mtimeMs !== rec.localMtimeMs) waiting++;
    }
    waiting += records.size - seen.size;

    const known = Object.fromEntries(Object.entries(state.folders).filter(([path]) => under(path)));
    const folders = everything ? [""] : [...places.values()].sort();
    return { folders, waiting, covers, records, known };
}

/** One sentence about locked folders, or null. */
export function describeLockedFolders({ folders, waiting }: LockedReport): string | null {
    if (folders.length === 0) return null;
    const one = folders.length === 1;
    const shown = folders.slice(0, 3).join(", ") + (folders.length > 3 ? ` and ${folders.length - 3} more` : "");
    const what = !one ? `${folders.length} folders are locked on dosya (${shown}). Their files`
        : folders[0] === "" ? "the synced folder is locked on dosya. Its files"
        : `the folder ${shown} is locked on dosya. Its files`;
    return `${what} stay as they are on both sides and are synced again when the lock is gone.`
        + (waiting > 0 ? ` ${waiting} change${waiting === 1 ? "" : "s"} made here wait${waiting === 1 ? "s" : ""} until then.` : "");
}
