/**
 * Bug report 2026-12-05 (CLI 1.1.8), planner side:
 *
 * - Issues 5 and 6: a file renamed on the server while its content changed
 *   (a new server version, or a local edit) was only moved. The content
 *   change was absorbed into the next state record and never synced, while
 *   every later run reported nothing to do.
 * - Issues 3 and 4: deletions held back by the safety valve were simply
 *   dropped, so the next run copied the "deleted" files back. The planner now
 *   reports what it held, so the engine can keep it pending.
 */
import { describe, it, expect } from "bun:test";
import { reconcile, reconcilePlan, type ReconcileInput } from "../../src/sync/reconcile";
import type { LocalEntry } from "../../src/sync/scan";
import type { RemoteFile, SyncFileRecord, SyncPairState } from "../../src/sync/types";

function rec(over: Partial<SyncFileRecord> = {}): SyncFileRecord {
    return {
        remoteId: "r1", remoteName: "a.txt", remoteFolderId: null, remoteSize: 3,
        remoteUpdatedAt: 100, remoteVersion: 1,
        localPath: "a.txt", localSize: 3, localMtimeMs: 100_000, syncedAt: 100, ...over,
    };
}
function remoteFile(over: Partial<RemoteFile> = {}): RemoteFile {
    return { id: "r1", name: "a.txt", folderId: null, size: 3, updatedAt: 100, version: 1, relPath: "a.txt", ...over };
}
function local(over: Partial<LocalEntry> = {}): LocalEntry {
    return { size: 3, mtimeMs: 100_000, isDir: false, ...over };
}
function state(files: Record<string, SyncFileRecord> = {}): SyncPairState {
    return { pairId: "p", lastFullSyncAt: 0, files, folders: {}, permanentFailures: {} };
}
function input(over: Partial<ReconcileInput>): ReconcileInput {
    return {
        local: new Map(), remote: new Map(), state: state(),
        mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false, ...over,
    };
}

const renamed = (over: Partial<RemoteFile> = {}) => remoteFile({ name: "b.txt", relPath: "b.txt", ...over });

describe("remote rename combined with a content change (issues 5 and 6)", () => {
    it("a plain rename is still just a local move", () => {
        const acts = reconcile(input({
            local: new Map([["a.txt", local()]]),
            remote: new Map([["r1", renamed()]]),
            state: state({ r1: rec() }),
        }));
        expect(acts).toEqual([{ kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" }]);
    });

    it("rename + new server version: downloads the new content, then moves", () => {
        const acts = reconcile(input({
            local: new Map([["a.txt", local()]]),
            remote: new Map([["r1", renamed({ size: 9, updatedAt: 200, version: 2 })]]),
            state: state({ r1: rec() }),
        }));
        expect(acts).toEqual([
            // Written at the OLD local path (the executor downloads before it moves),
            // recorded under the new one.
            { kind: "download-update", relPath: "b.txt", remoteId: "r1", localPath: "a.txt", size: 9, expectLocal: { size: 3, mtimeMs: 100000 } },
            { kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" },
        ]);
    });

    it("rename + local edit: uploads the edit under the new name, then moves", () => {
        const acts = reconcile(input({
            local: new Map([["a.txt", local({ size: 5, mtimeMs: 300_000 })]]),
            remote: new Map([["r1", renamed()]]),
            state: state({ r1: rec() }),
        }));
        expect(acts).toEqual([
            { kind: "upload-update", relPath: "b.txt", localPath: "a.txt", folderId: null, remoteId: "r1" },
            { kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" },
        ]);
    });

    it("rename + both changed, last-write-wins: the newer side wins and the file still moves", () => {
        // Local edit at 400 s is newer than the server's change at 200 s.
        const acts = reconcile(input({
            local: new Map([["a.txt", local({ size: 5, mtimeMs: 400_000 })]]),
            remote: new Map([["r1", renamed({ size: 9, updatedAt: 200, version: 2 })]]),
            state: state({ r1: rec() }),
        }));
        expect(acts).toEqual([
            { kind: "upload-update", relPath: "b.txt", localPath: "a.txt", folderId: null, remoteId: "r1" },
            { kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" },
        ]);
    });

    it("rename + both changed, keep-both: the local edit is kept as a conflicted copy at the old path", () => {
        const acts = reconcile(input({
            local: new Map([["a.txt", local({ size: 5, mtimeMs: 400_000 })]]),
            remote: new Map([["r1", renamed({ size: 9, updatedAt: 200, version: 2 })]]),
            state: state({ r1: rec() }),
            conflictStrategy: "keep-both",
        }));
        expect(acts).toEqual([
            { kind: "conflict", relPath: "b.txt", remoteId: "r1", localMtimeMs: 400_000, remoteUpdatedAt: 200, remoteSize: 9, localPath: "a.txt" },
        ]);
    });

    it("pull mode: rename + local edit does not upload, only moves", () => {
        const acts = reconcile(input({
            local: new Map([["a.txt", local({ size: 5, mtimeMs: 300_000 })]]),
            remote: new Map([["r1", renamed()]]),
            state: state({ r1: rec() }),
            mode: "pull",
        }));
        expect(acts).toEqual([{ kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" }]);
    });
});

/** `n` tracked files, all in sync, named f0..f{n-1}. */
function tracked(n: number) {
    const files: Record<string, SyncFileRecord> = {};
    const localMap = new Map<string, LocalEntry>();
    const remoteMap = new Map<string, RemoteFile>();
    for (let i = 0; i < n; i++) {
        const id = `r${i}`;
        const path = `f${i}.txt`;
        files[id] = rec({ remoteId: id, remoteName: path, localPath: path });
        localMap.set(path, local());
        remoteMap.set(id, remoteFile({ id, name: path, relPath: path }));
    }
    return { files, localMap, remoteMap };
}

describe("held-back deletions are reported, not dropped (issues 3 and 4)", () => {
    it("a mass local delete is held and every held action is returned", () => {
        const { files, localMap, remoteMap } = tracked(20);
        for (let i = 0; i < 15; i++) localMap.delete(`f${i}.txt`);
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files) }));
        expect(plan.actions).toEqual([]);
        expect(plan.holdReason).toBe("mass-delete");
        expect(plan.heldBack).toHaveLength(15);
        expect(plan.heldBack.every(a => a.kind === "delete-remote")).toBe(true);
    });

    it("a mass server-side delete (a removed folder) is held as delete-local", () => {
        const { files, localMap, remoteMap } = tracked(15);
        remoteMap.clear();
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files) }));
        expect(plan.actions).toEqual([]);
        expect(plan.heldBack).toHaveLength(15);
        expect(plan.heldBack.every(a => a.kind === "delete-local")).toBe(true);
    });

    it("an unreadable local folder holds even a single delete, with its own reason", () => {
        const { files, localMap, remoteMap } = tracked(3);
        localMap.delete("f0.txt");
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files), localIncomplete: true }));
        expect(plan.actions).toEqual([]);
        expect(plan.holdReason).toBe("local-incomplete");
        expect(plan.heldBack).toEqual([{ kind: "delete-remote", remoteId: "r0", relPath: "f0.txt" }]);
    });

    it("allowMassDelete applies a mass delete", () => {
        const { files, localMap, remoteMap } = tracked(20);
        for (let i = 0; i < 15; i++) localMap.delete(`f${i}.txt`);
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files), allowMassDelete: true }));
        expect(plan.heldBack).toEqual([]);
        expect(plan.holdReason).toBeNull();
        expect(plan.actions.filter(a => a.kind === "delete-remote")).toHaveLength(15);
    });

    it("allowMassDelete never lifts the hold for an incomplete scan", () => {
        const { files, localMap, remoteMap } = tracked(20);
        for (let i = 0; i < 15; i++) localMap.delete(`f${i}.txt`);
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files), allowMassDelete: true, localIncomplete: true }));
        expect(plan.heldBack).toHaveLength(15);
        expect(plan.holdReason).toBe("local-incomplete");
    });

    it("nothing is held when there are no deletions, even on an incomplete scan", () => {
        const { files, localMap, remoteMap } = tracked(3);
        const plan = reconcilePlan(input({ local: localMap, remote: remoteMap, state: state(files), localIncomplete: true }));
        expect(plan.heldBack).toEqual([]);
        expect(plan.holdReason).toBeNull();
    });
});
