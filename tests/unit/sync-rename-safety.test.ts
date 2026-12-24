/**
 * Server-side renames and local scan gaps must never cost anyone a file:
 * - a tracked file moved on the server into an ignored path keeps its local
 *   copy (it is not "deleted on the server");
 * - a tracked file renamed on the server onto a path where an unrelated local
 *   file sits never adopts that file: later server edits do not overwrite it,
 *   a server delete does not remove it, and a local edit to it is not uploaded
 *   into the renamed file;
 * - a download-update never writes over a local file that is not the one it
 *   was planned against;
 * - a local file the scan could not see (nested too deep, too large, now a
 *   symlink) is not read as deleted, so its server copy stays.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, renameSync, symlinkSync, truncateSync, statSync } from "fs";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { applyActions } from "../../src/sync/executor";
import { SyncRemote, buildRemotePaths } from "../../src/sync/remote";
import { reconcilePlan } from "../../src/sync/reconcile";
import { scanLocal, MAX_DEPTH, MAX_FILE_SIZE } from "../../src/sync/scan";
import { loadState } from "../../src/sync/state";
import { cycleStatus } from "../../src/sync/outcome";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let client: DosyaClient;
let seq = 0;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_rs_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const write = (rel: string, body: string) => {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
};
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const remoteBytes = (id: string) => new TextDecoder().decode(api.objects.get(id)!);

beforeEach(() => {
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "dosya-rs-cfg-"));
    root = mkdtempSync(join(tmpdir(), "dosya-rs-src-"));
    api = startFakeSyncApi();
    api.install();
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
});

/** First run: upload draft.txt and return its server id. */
async function syncedDraft(pair: SyncPair): Promise<string> {
    write("draft.txt", "my draft");
    const first = await runCycle(client, pair, false);
    expect(first.failures).toEqual([]);
    const id = api.paths().get("draft.txt");
    expect(id).toBeDefined();
    return id!;
}

describe("a tracked file moved on the server into an ignored path keeps its local copy", () => {
    it("renamed to report.dosya-upload (a built-in ignore): draft.txt stays", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, "report.dosya-upload");

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(read("draft.txt")).toBe("my draft");
        const notice = res.failures.find(f => f.path === "draft.txt");
        expect(notice?.pending).toBe(true);
        expect(notice?.error).toContain("report.dosya-upload");
        expect(cycleStatus(res)).toBe("partial");

        // Stable: the next run neither deletes it nor uploads a duplicate.
        const again = await runCycle(client, pair, false);
        expect(again.plan).toEqual([]);
        expect(read("draft.txt")).toBe("my draft");
        expect(api.files.size).toBe(1);
        // The server file itself is never touched.
        expect(api.files.has(id)).toBe(true);
    });

    it("moved under .git/: draft.txt stays", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, ".git/objects/draft.txt");

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(read("draft.txt")).toBe("my draft");
        expect(existsSync(join(root, ".git"))).toBe(false);
    });

    it("moved into a folder the pair excludes (secret/**): draft.txt stays", async () => {
        const pair = makePair({ excludes: ["secret/**"] });
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, "secret/draft.txt");

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(read("draft.txt")).toBe("my draft");
    });

    it("a pull mode does not delete it either", async () => {
        const pair = makePair({ syncMode: "pull" });
        write("draft.txt", "my draft");
        const id = api.addRemoteFile("draft.txt", "my draft");
        // Adopt the pair by pulling; the local file is identical, so make it
        // tracked through one two-way run first.
        await runCycle(client, { ...pair, syncMode: "two-way" }, false);
        expect(loadState(pair.id).files[id]).toBeDefined();
        api.moveRemoteFile(id, "draft.txt.dosya-upload");

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(read("draft.txt")).toBe("my draft");
    });

    it("push mode: the local copy is uploaded again at its own path, as before", async () => {
        const pair = makePair({ syncMode: "push" });
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, "report.dosya-upload");
        const res = await runCycle(client, pair, false);
        expect(res.plan.map(a => a.kind)).toEqual(["upload-new"]);
        expect(read("draft.txt")).toBe("my draft");
        expect(api.paths().has("draft.txt")).toBe(true);
        expect(api.files.has(id)).toBe(true);
    });

    it("unchanged: a tracked file whose LOCAL path becomes ignored is left alone on both sides", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        const res = await runCycle(client, { ...pair, excludes: ["draft.txt"] }, false);
        expect(res.plan).toEqual([]);
        expect(res.failures).toEqual([]);
        expect(read("draft.txt")).toBe("my draft");
        expect(api.files.has(id)).toBe(true);
    });

    it("once the local copy is removed, the record goes and nothing is deleted on the server", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, "report.dosya-upload");
        await runCycle(client, pair, false);
        rmSync(join(root, "draft.txt"));

        const res = await runCycle(client, pair, false);
        expect(res.plan).toEqual([]);
        expect(api.files.has(id)).toBe(true);
        expect(loadState(pair.id).files[id]).toBeUndefined();
    });
});

describe("a server rename onto an untracked local file never adopts it", () => {
    async function renamedOntoVictim(pair: SyncPair): Promise<string> {
        const id = await syncedDraft(pair);
        // Between runs: someone renames the shared file to report.txt on the
        // server, and this computer has its own, unrelated report.txt.
        write("report.txt", "VICTIM");
        api.moveRemoteFile(id, "report.txt");
        const res = await runCycle(client, pair, false);
        expect(read("report.txt")).toBe("VICTIM");
        expect(read("draft.txt")).toBe("my draft");
        const notice = res.failures.find(f => f.path === "draft.txt");
        expect(notice?.pending).toBe(true);
        expect(notice?.error).toContain("report.txt");
        // The record stays on draft.txt; report.txt is not tracked.
        const rec = loadState(pair.id).files[id];
        expect(rec?.localPath).toBe("draft.txt");
        return id;
    }

    it("a later server edit does not overwrite the local report.txt", async () => {
        const pair = makePair();
        const id = await renamedOntoVictim(pair);
        api.updateRemoteFile(id, "attacker v2");

        await runCycle(client, pair, false);
        expect(read("report.txt")).toBe("VICTIM");
    });

    it("a later server delete does not remove the local report.txt", async () => {
        const pair = makePair();
        const id = await renamedOntoVictim(pair);
        api.files.delete(id);

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-local" && a.localPath === "report.txt")).toBe(false);
        expect(read("report.txt")).toBe("VICTIM");
    });

    it("a local edit of report.txt is not uploaded as a new version of the renamed file", async () => {
        const pair = makePair();
        const id = await renamedOntoVictim(pair);
        const versionBefore = api.files.get(id)!.current_version;
        write("report.txt", "VICTIM edited, longer");

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "upload-update" && a.remoteId === id)).toBe(false);
        expect(api.files.get(id)!.current_version).toBe(versionBefore);
        expect(remoteBytes(id)).toBe("my draft");
    });

    it("push mode: the renamed file stays tracked at its old local path, and the occupant is never uploaded into it", async () => {
        const pair = makePair({ syncMode: "push" });
        const id = await syncedDraft(pair);
        write("report.txt", "VICTIM");
        api.moveRemoteFile(id, "report.txt");
        await runCycle(client, pair, false);
        expect(loadState(pair.id).files[id]?.localPath).toBe("draft.txt");

        write("report.txt", "VICTIM edited, longer");
        write("draft.txt", "my draft, edited here");
        const res = await runCycle(client, pair, false);
        // The edit of draft.txt went up. report.txt cannot, and the run says so.
        expect(res.failures.map(f => [f.path, f.pending])).toEqual([["report.txt", true]]);
        expect(remoteBytes(id)).toBe("my draft, edited here");
        expect(read("report.txt")).toBe("VICTIM edited, longer");
    });

    it("plain renames still move the local file", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.moveRemoteFile(id, "final.txt");
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(read("final.txt")).toBe("my draft");
        expect(existsSync(join(root, "draft.txt"))).toBe(false);
        expect(loadState(pair.id).files[id]?.localPath).toBe("final.txt");
    });

    it("the planner adopts the new path only when the engine proved the bytes are the same", () => {
        const rec = {
            remoteId: "r1", remoteName: "a.txt", remoteFolderId: null, remoteSize: 3, remoteUpdatedAt: 100, remoteVersion: 1,
            localPath: "a.txt", localSize: 3, localMtimeMs: 100_000, syncedAt: 100,
        };
        const base = {
            local: new Map([["a.txt", { size: 3, mtimeMs: 100_000, isDir: false }], ["b.txt", { size: 3, mtimeMs: 200_000, isDir: false }]]),
            remote: new Map([["r1", { id: "r1", name: "b.txt", folderId: null, size: 3, updatedAt: 150, version: 1, relPath: "b.txt" }]]),
            state: { pairId: "p", lastFullSyncAt: 0, files: { r1: rec }, folders: {}, permanentFailures: {} },
            mode: "two-way" as const, conflictStrategy: "last-write-wins" as const, localIncomplete: false,
        };
        const occupied = reconcilePlan(base);
        expect(occupied.actions).toEqual([]);
        expect(occupied.keepRecords).toEqual(["r1"]);
        expect(occupied.notices.map(n => n.kind)).toEqual(["rename-target-occupied"]);

        const same = reconcilePlan({ ...base, sameBytes: id => id === "r1" });
        expect([...same.matched]).toEqual([["r1", "b.txt"]]);
        // The copy left at the old name is a file of its own, and goes up again.
        expect(same.actions.map(a => [a.kind, "localPath" in a && a.localPath])).toEqual([["upload-new", "a.txt"]]);
        expect(same.keepRecords).toEqual([]);
        expect(same.notices).toEqual([]);
    });
});

describe("download-update only replaces the file it was planned against", () => {
    it("keeps a file that changed since the plan as a conflicted copy", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.updateRemoteFile(id, "server v2");
        const planned = statSync(join(root, "draft.txt"));
        // Someone else's bytes land at the path after the scan.
        write("draft.txt", "VICTIM bytes, different size");

        const remote = new SyncRemote(client, "ws_test");
        const snap = await remote.snapshot(null);
        const remoteById = buildRemotePaths(snap.files, snap.folders, null);
        const res = await applyActions(remote, pair, [{
            kind: "download-update", relPath: "draft.txt", remoteId: id, localPath: "draft.txt", size: 9,
            expectLocal: { size: planned.size, mtimeMs: planned.mtimeMs },
        }], snap.folders, undefined, remoteById);

        expect(res.failures).toEqual([]);
        expect(res.conflicts).toBe(1);
        expect(read("draft.txt")).toBe("server v2");
        const copies = readdirSync(root).filter(n => n.includes("conflicted copy"));
        expect(copies.length).toBe(1);
        expect(read(copies[0])).toBe("VICTIM bytes, different size");
    });

    it("replaces the file normally when it is the one planned against", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        api.updateRemoteFile(id, "server v2");
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(res.conflicts).toBe(0);
        expect(read("draft.txt")).toBe("server v2");
        expect(readdirSync(root).some(n => n.includes("conflicted copy"))).toBe(false);
    });
});

describe("a local file the scan could not see is not deleted on the server", () => {
    it(`file moved ${MAX_DEPTH + 1} folders deep: the server copy stays`, async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        const deep = Array.from({ length: MAX_DEPTH + 1 }, (_, i) => `d${i}`).join("/");
        mkdirSync(join(root, deep), { recursive: true });
        renameSync(join(root, "draft.txt"), join(root, deep, "draft.txt"));

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-remote")).toBe(false);
        expect(api.files.has(id)).toBe(true);
        expect(res.skippedLocal.map(s => s.reason)).toEqual(["too-deep"]);
        expect(cycleStatus(res)).toBe("partial");
        // Still tracked, so a later complete scan can decide properly.
        expect(loadState(pair.id).files[id]).toBeDefined();
    });

    it("a sparse file over the size limit marks the scan incomplete", async () => {
        const big = join(root, "huge.bin");
        writeFileSync(big, "");
        try {
            truncateSync(big, MAX_FILE_SIZE + 1);
            const scan = await scanLocal(root, () => false);
            expect(scan.incomplete).toBe(true);
            expect(scan.entries.has("huge.bin")).toBe(false);
            expect(scan.skipped).toEqual([{ path: "huge.bin", reason: "too-large" }]);
        } finally {
            rmSync(big, { force: true });
        }
    });

    it("a tracked file replaced by a symlink: the server copy stays", async () => {
        const pair = makePair();
        const id = await syncedDraft(pair);
        write("elsewhere.txt", "x");
        await runCycle(client, pair, false);
        rmSync(join(root, "draft.txt"));
        symlinkSync(join(root, "elsewhere.txt"), join(root, "draft.txt"));

        const res = await runCycle(client, pair, false);
        expect(res.plan.some(a => a.kind === "delete-remote" && a.remoteId === id)).toBe(false);
        expect(api.files.has(id)).toBe(true);
        expect(loadState(pair.id).files[id]).toBeDefined();
    });
});
