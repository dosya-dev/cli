/**
 * What becomes of synced files that an ignore rule covers, and of those that
 * one no longer covers.
 *
 * An ignored file is not part of the pair: nothing is planned for it and
 * nothing is deleted because of it. Its record is only put aside. Thrown away,
 * the two files met as strangers once the rule was taken out again, and a push
 * sent the old copy over a version saved on the server in the meantime.
 */
import type { RemoteFile, SyncFileRecord, SyncPairState } from "./types";
import type { LocalEntry } from "./scan";

export interface IgnoredSplit {
    /** The state to plan with: without the ignored files, with those that are back. */
    state: SyncPairState;
    /** The records to keep aside, by server id. */
    ignored: Record<string, SyncFileRecord>;
    /** Local paths of files that were synced until now. */
    newlyIgnored: string[];
}

export function setIgnoredAside(
    loaded: SyncPairState,
    isExcluded: (relPath: string) => boolean,
    local: Map<string, LocalEntry>,
    remote: Map<string, RemoteFile>,
    remoteIncomplete: boolean,
): IgnoredSplit {
    const files: Record<string, SyncFileRecord> = {};
    const ignored: Record<string, SyncFileRecord> = {};
    const newlyIgnored: string[] = [];
    for (const [id, rec] of Object.entries(loaded.files)) {
        if (!isExcluded(rec.localPath)) { files[id] = rec; continue; }
        ignored[id] = rec;
        newlyIgnored.push(rec.localPath);
    }

    const before = Object.entries(loaded.ignored ?? {});
    const remoteByPath = new Map(before.length === 0 ? [] : [...remote.values()].map(r => [r.relPath, r]));
    for (const [id, rec] of before) {
        // Tracked again under another name, or gone from the server for good.
        if (loaded.files[id]) continue;
        const there = remoteByPath.get(rec.localPath);
        if (isExcluded(rec.localPath)) {
            if (there || remote.has(id) || remoteIncomplete) ignored[id] = rec;
            continue;
        }
        // Back in the pair. The record counts only while both sides have a
        // file of this name: one that is missing was not deleted in this pair,
        // so it is not deleted on the other side either.
        const here = local.get(rec.localPath);
        if (here && !here.isDir && there && (there.id === id || !loaded.files[there.id])) files[id] = rec;
    }
    return { state: { ...loaded, files }, ignored, newlyIgnored: newlyIgnored.sort() };
}

/** One line for the run that finds synced files ignored, or null. It is the last run that mentions them. */
export function describeNewlyIgnored(paths: string[]): string | null {
    if (paths.length === 0) return null;
    const one = paths.length === 1;
    const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "");
    return `${paths.length} file${one ? " that was" : "s that were"} synced before ${one ? "is" : "are"} now ignored: ${shown}. `
        + `Nothing is deleted, but changes to ${one ? "it" : "them"} are no longer synced. `
        + `If you did not want that, check .dosyaignore and the pair's --exclude patterns.`;
}
