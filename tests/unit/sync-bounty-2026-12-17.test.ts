/**
 * Security reports of 2026-12-15 against the sync engine, replayed as the
 * reporters' own harnesses (real runCycle against the in-memory fake API):
 *
 * - ct_H6vVGgUW7SwOMzEW2VIrL: a shared file renamed or moved on the server
 *   into a path this pair ignores (*.dosya-upload, .git/, a custom exclude)
 *   read as "deleted on the server" and every member's local copy was
 *   deleted. The local copy now stays, the record is kept, and the run says
 *   so on every cycle.
 * - ct_8ztdxhAwTOr17eDWPJGNv: a server rename onto a path where an untracked
 *   local file sits made the state adopt that file; the next server edit
 *   overwrote it, a server delete removed it, and a local edit uploaded its
 *   content into the renamed file. None of that happens any more.
 * - ct_Gi6pPoQkKT4QeOQuPTZUo: a tracked file that falls out of the local scan
 *   (nested too deep, over the size limit) read as deleted locally and its
 *   server copy was deleted. The scan now marks itself incomplete and the
 *   deletion valve holds, with its own reason.
 * - ct_sOhK3bR6qnTvAUk3wKdcB: a server file deeper than the scan goes was
 *   downloaded and, a cycle later, deleted on the server. It is now never
 *   downloaded; the run reports it as not synced.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, renameSync, truncateSync } from "fs";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, describeHeldBack } from "../../src/sync/engine";
import { scanLocal, deeperThanScan, MAX_DEPTH, MAX_FILE_SIZE } from "../../src/sync/scan";
import { pairExcludes } from "../../src/sync/config";
import { loadState } from "../../src/sync/state";
import { cycleStatus } from "../../src/sync/outcome";
import { SyncRemote } from "../../src/sync/remote";
import type { SyncPair } from "../../src/sync/types";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let pair: SyncPair;
let client: DosyaClient;
let remote: SyncRemote;
let seq = 0;

const write = (rel: string, body: string) => {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
};
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const remoteBytes = (id: string) => new TextDecoder().decode(api.objects.get(id)!);
const deepDir = (levels: number) => Array.from({ length: levels }, (_, i) => `d${i}`).join("/");

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "poc-h1-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "poc-h1-src-"));
    api = startFakeSyncApi();
    api.install();
    client = new DosyaClient(api.base, "dos_test");
    remote = new SyncRemote(client, "ws_test");
    pair = {
        id: `p_h1_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "keep-both", excludes: [], pollIntervalMs: 0,
    };
});

afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
});

/** Cycle 0 of every report: draft.txt is synced; returns its server id. */
async function syncedDraft(body = "DRAFT-CONTENT"): Promise<string> {
    write("draft.txt", body);
    const r0 = await runCycle(client, pair, false);
    expect(r0.failures).toEqual([]);
    const id = api.paths().get("draft.txt")!;
    expect(id).toBeTruthy();
    return id;
}

describe("ct_H6vVGgUW7SwOMzEW2VIrL: a tracked file renamed on the server into an ignored path", () => {
    function expectKept(r: Awaited<ReturnType<typeof runCycle>>, id: string, remotePath: string) {
        expect(r.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(existsSync(join(root, "draft.txt"))).toBe(true);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        expect(api.paths().has(remotePath)).toBe(true);   // the server copy is untouched
        const notice = r.failures.find(f => f.path === "draft.txt");
        expect(notice?.pending).toBe(true);
        expect(notice?.error).toContain(remotePath);
        expect(notice?.error).toContain("ignores");
        expect(cycleStatus(r)).toBe("partial");
        // Still tracked, so the next run reports it again instead of reading
        // the local file as new and uploading a duplicate.
        expect(loadState(pair.id).files[id]?.localPath).toBe("draft.txt");
    }

    it("A2: moved into a folder the pair excludes (secret/**): the local copy stays", async () => {
        pair.excludes = ["secret/**"];
        const id1 = await syncedDraft();
        api.addRemoteFolderPath("secret");
        await remote.renameFile(id1, "config.txt");
        await remote.moveFile(id1, [...api.folders.values()].find(f => f.name === "secret")!.id);

        const r = await runCycle(client, pair, false);
        expectKept(r, id1, "secret/config.txt");
        // The next cycle reports it again and still deletes nothing.
        const again = await runCycle(client, pair, false);
        expectKept(again, id1, "secret/config.txt");
        expect(api.files.size).toBe(1);   // no duplicate upload of the kept local copy
    });

    it("A2: an unchanged tracked file that simply becomes excluded is left alone", async () => {
        await syncedDraft();
        pair.excludes = ["draft.txt"];
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(r.applied).toBe(0);
        expect(existsSync(join(root, "draft.txt"))).toBe(true);
        expect(api.paths().has("draft.txt")).toBe(true);
    });

    it("A2b: moved under .git/ (a built-in ignore): the local copy stays", async () => {
        const id1 = await syncedDraft();
        const folderId = api.addRemoteFolderPath(".git");
        await remote.moveFile(id1, folderId);
        const r = await runCycle(client, pair, false);
        expectKept(r, id1, ".git/draft.txt");
    });

    it("A2c: renamed to report.dosya-upload (a built-in ignore, no folder needed): the local copy stays", async () => {
        const id1 = await syncedDraft();
        await remote.renameFile(id1, "report.dosya-upload");
        const r = await runCycle(client, pair, false);
        expectKept(r, id1, "report.dosya-upload");
    });

    it("A2c: renamed back afterwards, the pair is simply in sync again", async () => {
        const id1 = await syncedDraft();
        await remote.renameFile(id1, "report.dosya-upload");
        await runCycle(client, pair, false);
        await remote.renameFile(id1, "draft.txt");
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(r.plan).toEqual([]);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        expect(api.files.size).toBe(1);
        expect(loadState(pair.id).files[id1]?.localPath).toBe("draft.txt");
    });

    it("pull mode does not delete it either", async () => {
        pair.syncMode = "pull";
        const id1 = api.addRemoteFile("draft.txt", "DRAFT-CONTENT");
        const r0 = await runCycle(client, pair, false);
        expect(r0.failures).toEqual([]);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        await remote.renameFile(id1, "report.dosya-upload");
        const r = await runCycle(client, pair, false);
        expect(r.plan.some(a => a.kind === "delete-local")).toBe(false);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
    });
});

describe("ct_8ztdxhAwTOr17eDWPJGNv: a server rename onto a path occupied by an untracked local file", () => {
    /** Cycle 1 of the report: the rename lands while report.txt is local-only. */
    async function renamedOntoVictim(): Promise<string> {
        const id1 = await syncedDraft();
        write("report.txt", "VICTIM-PRIVATE-DATA");
        await remote.renameFile(id1, "report.txt");
        const r1 = await runCycle(client, pair, false);
        expect(r1.applied).toBe(0);
        expect(read("report.txt")).toBe("VICTIM-PRIVATE-DATA");
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        // Not silent: the run says what is in the way.
        const notice = r1.failures.find(f => f.path === "draft.txt");
        expect(notice?.pending).toBe(true);
        expect(notice?.error).toContain("report.txt");
        // The record has NOT adopted the victim's file.
        const st = loadState(pair.id);
        expect(st.files[id1].localPath).toBe("draft.txt");
        expect(st.files[id1].localSize).toBe("DRAFT-CONTENT".length);
        return id1;
    }

    it("A1: a later server edit does not overwrite the occupant", async () => {
        const id1 = await renamedOntoVictim();
        api.updateRemoteFile(id1, "ATTACKER-CONTROLLED-BODY");
        const r2 = await runCycle(client, pair, false);
        expect(r2.plan.some(a => (a.kind === "download-update" || a.kind === "download-new") && a.localPath === "report.txt")).toBe(false);
        expect(read("report.txt")).toBe("VICTIM-PRIVATE-DATA");
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        expect(r2.failures.some(f => f.path === "draft.txt" && f.pending)).toBe(true);
    });

    it("A1: a later server delete does not remove the occupant", async () => {
        const id1 = await renamedOntoVictim();
        await remote.deleteFile(id1);
        const r3 = await runCycle(client, pair, false);
        expect(r3.plan.some(a => a.kind === "delete-local" && a.localPath === "report.txt")).toBe(false);
        expect(existsSync(join(root, "report.txt"))).toBe(true);
        expect(read("report.txt")).toBe("VICTIM-PRIVATE-DATA");
    });

    it("A1: a local edit of the occupant is not uploaded as a version of the renamed file", async () => {
        const id1 = await renamedOntoVictim();
        const versionBefore = api.files.get(id1)!.current_version;
        write("report.txt", "VICTIM-PRIVATE-DATA, edited and longer");
        const r = await runCycle(client, pair, false);
        expect(r.plan.some(a => a.kind === "upload-update" && a.remoteId === id1)).toBe(false);
        expect(api.files.get(id1)!.current_version).toBe(versionBefore);
        expect(remoteBytes(id1)).toBe("DRAFT-CONTENT");
        // ...nor as a new file at the name the server file now holds.
        expect(api.paths().get("report.txt")).toBe(id1);
        expect(api.files.size).toBe(1);
    });

    it("once the occupant is moved out of the way, the rename goes through", async () => {
        const id1 = await renamedOntoVictim();
        renameSync(join(root, "report.txt"), join(root, "mine.txt"));
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(read("report.txt")).toBe("DRAFT-CONTENT");
        expect(existsSync(join(root, "draft.txt"))).toBe(false);
        expect(read("mine.txt")).toBe("VICTIM-PRIVATE-DATA");
        expect(loadState(pair.id).files[id1]?.localPath).toBe("report.txt");
    });
});

describe("ct_Gi6pPoQkKT4QeOQuPTZUo: a tracked file that falls out of the local scan", () => {
    it(`A3: moved ${MAX_DEPTH + 1} folders deep, the scan is incomplete and the server copy stays`, async () => {
        write("d/draft.txt", "DEEP-CONTENT");
        await runCycle(client, pair, false);
        const id = api.paths().get("d/draft.txt")!;
        const deep = deepDir(MAX_DEPTH + 1);
        mkdirSync(join(root, deep), { recursive: true });
        renameSync(join(root, "d", "draft.txt"), join(root, deep, "draft.txt"));

        const scan = await scanLocal(root, pairExcludes(pair), {});
        expect(scan.entries.has(`${deep}/draft.txt`)).toBe(false);
        expect(scan.incomplete).toBe(true);
        expect(scan.skipped.map(s => s.reason)).toEqual(["too-deep"]);

        const r = await runCycle(client, pair, false);
        expect(r.plan.some(a => a.kind === "delete-remote")).toBe(false);
        expect(api.paths().has("d/draft.txt")).toBe(true);
        expect(api.files.has(id)).toBe(true);
        expect(r.skippedLocal).toEqual([{ path: deepDir(MAX_DEPTH + 1), reason: "too-deep" }]);
        expect(cycleStatus(r)).toBe("partial");
        expect(loadState(pair.id).files[id]).toBeDefined();
    });

    it("A3: a file over MAX_FILE_SIZE marks the scan incomplete", async () => {
        const big = join(root, "big.mov");
        writeFileSync(big, "");
        try {
            truncateSync(big, MAX_FILE_SIZE + 1);
            const scan = await scanLocal(root, pairExcludes(pair), {});
            expect(scan.entries.has("big.mov")).toBe(false);
            expect(scan.incomplete).toBe(true);
            expect(scan.skipped).toEqual([{ path: "big.mov", reason: "too-large" }]);
        } finally {
            rmSync(big, { force: true });
        }
    });

    it("deletions made while paths are out of reach are held, with their own reason and wording", async () => {
        write("a.txt", "A");
        write("d/draft.txt", "DEEP-CONTENT");
        await runCycle(client, pair, false);
        const deep = deepDir(MAX_DEPTH + 1);
        mkdirSync(join(root, deep), { recursive: true });
        renameSync(join(root, "d", "draft.txt"), join(root, deep, "draft.txt"));
        rmSync(join(root, "a.txt"));   // a real local deletion, in the same run

        // Two deletions are held: a.txt really is gone, and d/draft.txt is
        // gone from its recorded path (the engine cannot tell a move out of
        // reach from a deletion). Neither reaches the server.
        const r = await runCycle(client, pair, false);
        expect(r.heldBack.count).toBe(2);
        expect(r.heldBack.reason).toBe("local-unscanned");
        expect(r.heldBack.actions.map(a => a.relPath).sort()).toEqual(["a.txt", "d/draft.txt"]);
        expect(r.plan.some(a => a.kind === "delete-remote")).toBe(false);
        expect(api.paths().has("a.txt")).toBe(true);
        expect(api.paths().has("d/draft.txt")).toBe(true);
        const line = describeHeldBack(r.heldBack, "0123456789ab")!;
        expect(line).toContain("held back 2 deletions");
        expect(line).toContain("1 local path is outside the scan's reach");
        expect(line).not.toContain("could not be read");
    });

    it("an unreadable folder still reports the read failure as before", async () => {
        write("a.txt", "A");
        await runCycle(client, pair, false);
        mkdirSync(join(root, "locked"));
        rmSync(join(root, "a.txt"));
        const { chmodSync } = await import("fs");
        chmodSync(join(root, "locked"), 0o000);
        try {
            const r = await runCycle(client, pair, false);
            expect(r.heldBack.reason).toBe("local-incomplete");
            expect(describeHeldBack(r.heldBack, "0123456789ab")).toContain("could not be read");
        } finally {
            chmodSync(join(root, "locked"), 0o755);
        }
    });
});

describe("ct_sOhK3bR6qnTvAUk3wKdcB: a server file nested deeper than the scan goes", () => {
    it("deeperThanScan matches exactly what scanLocal leaves out", () => {
        expect(deeperThanScan(`${deepDir(MAX_DEPTH)}/f.txt`)).toBe(false);   // deepest folder the scan reads
        expect(deeperThanScan(`${deepDir(MAX_DEPTH + 1)}/f.txt`)).toBe(true);
        expect(deeperThanScan("f.txt")).toBe(false);
    });

    it("is never downloaded, is reported as not synced, and is not deleted on the next cycle", async () => {
        const deep = `${deepDir(MAX_DEPTH + 1)}/file.txt`;
        const deepId = api.addRemoteFile(deep, "DEEP");
        api.addRemoteFile("shallow.txt", "SHALLOW");

        const r1 = await runCycle(client, pair, false);
        expect(existsSync(join(root, deep))).toBe(false);
        expect(read("shallow.txt")).toBe("SHALLOW");   // the rest of the pair syncs as usual
        const f = r1.failures.find(x => x.path === deep);
        expect(f?.pending).toBe(true);
        expect(f?.action).toBe(`too-deep ${deep}`);
        expect(f?.error).toContain("not downloaded");
        expect(cycleStatus(r1)).toBe("partial");
        expect(loadState(pair.id).files[deepId]).toBeUndefined();

        const r2 = await runCycle(client, pair, false);
        expect(r2.plan.some(a => a.kind === "delete-remote" || a.kind === "delete-local")).toBe(false);
        expect(api.files.has(deepId)).toBe(true);
        expect(r2.failures.some(x => x.path === deep && x.pending)).toBe(true);
        expect(r2.heldBack.count).toBe(0);
    });

    it("a tracked file moved on the server that deep keeps its local copy, uploads no duplicate", async () => {
        const id1 = await syncedDraft();
        const folderId = api.addRemoteFolderPath(deepDir(MAX_DEPTH + 1));
        await remote.moveFile(id1, folderId);

        const r = await runCycle(client, pair, false);
        expect(r.plan).toEqual([]);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        expect(api.files.size).toBe(1);
        expect(api.files.has(id1)).toBe(true);
        expect(r.failures.some(f => f.pending && f.action.startsWith("too-deep "))).toBe(true);
        expect(loadState(pair.id).files[id1]?.localPath).toBe("draft.txt");

        // Moved back within reach: a plain rename, nothing lost, nothing doubled.
        await remote.moveFile(id1, null);
        const back = await runCycle(client, pair, false);
        expect(back.failures).toEqual([]);
        expect(read("draft.txt")).toBe("DRAFT-CONTENT");
        expect(api.files.size).toBe(1);
    });
});
