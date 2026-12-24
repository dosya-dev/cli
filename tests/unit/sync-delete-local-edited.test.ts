/**
 * A file deleted on the server is removed from this computer at the very end
 * of a run, after every transfer. The person may have edited it since the run
 * looked at it. That edit must survive the run, be reported, and reach the
 * server on the next run. A file nobody touched is still removed.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { applyActions } from "../../src/sync/executor";
import { reconcilePlan } from "../../src/sync/reconcile";
import { loadState } from "../../src/sync/state";
import { cycleStatus, exitCodeForStatuses, perFileResults } from "../../src/sync/outcome";
import { EXIT } from "../../src/output";
import { pairId, saveSyncConfig } from "../../src/sync/config";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";
import type { SyncPair, SyncPairState, SyncProgress } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
let seq = 0;
const savedXdg = process.env.XDG_CONFIG_HOME;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_dle_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => {
    mkdirSync(join(at(rel), ".."), { recursive: true });
    writeFileSync(at(rel), body);
};
const read = (rel: string) => readFileSync(at(rel), "utf8");
const remoteText = (rel: string) => new TextDecoder().decode(api.objects.get(api.paths().get(rel)!)!);

/** Run one cycle and do `edit` after the plan was made, before it is applied. */
async function cycleWithEdit(pair: SyncPair, edit: () => void) {
    let done = false;
    const res = await runCycle(client, pair, false, (ev: SyncProgress) => {
        if (ev.kind === "plan" && !done) { done = true; edit(); }
    });
    expect(done).toBe(true);
    return res;
}

/** keep.txt and `rel` in sync on both sides, then `rel` deleted on the server. */
async function deletedOnServer(pair: SyncPair, rel = "report.txt", body = "first draft"): Promise<string> {
    write("keep.txt", "stays");
    write(rel, body);
    const first = await runCycle(client, { ...pair, syncMode: "two-way" }, false);
    expect(first.failures).toEqual([]);
    const id = api.paths().get(rel)!;
    expect(id).toBeDefined();
    api.files.delete(id);
    return id;
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-dle-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-dle-src-"));
    api = startFakeSyncApi();
    api.install();
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("a file edited while a run is about to delete it", () => {
    it("is kept, reported, and uploaded by the next run", async () => {
        const pair = makePair();
        const id = await deletedOnServer(pair);
        const before = statSync(at("report.txt"));

        const res = await cycleWithEdit(pair, () => write("report.txt", "a full afternoon of work"));

        expect(res.plan.map(a => a.kind)).toEqual(["delete-local"]);
        expect(read("report.txt")).toBe("a full afternoon of work");
        // Reported as not done: never counted as applied, and never exit 0.
        expect(res.applied).toBe(0);
        expect(res.failures.length).toBe(1);
        expect(res.failures[0].path).toBe("report.txt");
        expect(res.failures[0].error).toContain("kept");
        expect(perFileResults(res.plan, res.failures)[0].status).toBe("failed");
        expect(exitCodeForStatuses([cycleStatus(res)])).not.toBe(EXIT.OK);
        // The record keeps the version that was last in sync, not the edit.
        // Recording the edit would make the next run see "unchanged here, gone
        // on the server" and delete it after all.
        const rec = loadState(pair.id).files[id];
        expect(rec?.localSize).toBe(before.size);
        expect(rec?.localMtimeMs).toBe(before.mtimeMs);

        const second = await runCycle(client, pair, false);
        expect(second.failures).toEqual([]);
        expect(second.plan.map(a => a.kind)).toEqual(["upload-new"]);
        expect(read("report.txt")).toBe("a full afternoon of work");
        expect(remoteText("report.txt")).toBe("a full afternoon of work");

        const third = await runCycle(client, pair, false);
        expect(third.plan).toEqual([]);
        expect(read("report.txt")).toBe("a full afternoon of work");
        expect([...api.paths().keys()].sort()).toEqual(["keep.txt", "report.txt"]);
    });

    it("is kept when the edit leaves the size the same", async () => {
        const pair = makePair();
        await deletedOnServer(pair, "report.txt", "AAAA");
        const res = await cycleWithEdit(pair, () => {
            write("report.txt", "BBBB");
            utimesSync(at("report.txt"), new Date(), new Date(Date.now() + 5000));
        });
        expect(read("report.txt")).toBe("BBBB");
        expect(res.failures.length).toBe(1);
        await runCycle(client, pair, false);
        expect(remoteText("report.txt")).toBe("BBBB");
    });

    it("is kept when a new file took its place (an editor that saves by renaming)", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        await cycleWithEdit(pair, () => {
            rmSync(at("report.txt"));
            write("report.txt", "saved through a new file");
        });
        expect(read("report.txt")).toBe("saved through a new file");
        await runCycle(client, pair, false);
        expect(remoteText("report.txt")).toBe("saved through a new file");
    });

    it("does not stop the other deletions of the same run", async () => {
        const pair = makePair();
        write("old.txt", "old");
        write("notes/plan.txt", "plan");
        const id = await deletedOnServer(pair);
        api.files.delete(api.paths().get("old.txt")!);
        expect(id).toBeDefined();

        const res = await cycleWithEdit(pair, () => write("report.txt", "edited, longer than before"));
        expect(res.applied).toBe(1);
        expect(existsSync(at("old.txt"))).toBe(false);
        expect(read("report.txt")).toBe("edited, longer than before");
        expect(read("notes/plan.txt")).toBe("plan");
        expect(cycleStatus(res)).toBe("partial");
        expect(exitCodeForStatuses([cycleStatus(res)])).toBe(EXIT.PARTIAL);
    });

    it("a pull pair keeps it too, on this run and on the ones after it", async () => {
        const pair = makePair({ syncMode: "pull" });
        await deletedOnServer(pair);
        const res = await cycleWithEdit(pair, () => write("report.txt", "edited in a pull pair"));
        expect(res.failures.length).toBe(1);
        // A pull pair never uploads, so the message must not promise that.
        expect(res.failures[0].error).toContain("kept");
        expect(res.failures[0].error).not.toContain("upload");
        for (let i = 0; i < 3; i++) {
            const again = await runCycle(client, pair, false);
            expect(again.plan.some(a => a.kind === "delete-local")).toBe(false);
            expect(read("report.txt")).toBe("edited in a pull pair");
        }
        expect(api.paths().has("report.txt")).toBe(false);
    });

    it("is kept on every later run when its whole folder is gone from the server", async () => {
        const pair = makePair();
        await deletedOnServer(pair, "projects/report.txt");
        for (const [fid, f] of api.folders) if (f.name === "projects") api.folders.delete(fid);
        const res = await cycleWithEdit(pair, () => write("projects/report.txt", "edited while the folder went away"));
        expect(read("projects/report.txt")).toBe("edited while the folder went away");
        // The next run cannot upload it, so the message must not promise that.
        expect(res.failures.map(f => f.path)).toEqual(["projects/report.txt"]);
        expect(res.failures[0].error).toContain("Its folder is gone from dosya too");
        expect(res.failures[0].error).toContain("Move it to another folder to upload it.");
        expect(res.failures[0].error).not.toContain("The next run uploads");
        for (let i = 0; i < 3; i++) {
            const again = await runCycle(client, pair, false);
            expect(again.plan.some(a => a.kind === "delete-local")).toBe(false);
            expect(read("projects/report.txt")).toBe("edited while the folder went away");
        }
        // And what the message says works.
        write("elsewhere/report.txt", read("projects/report.txt"));
        rmSync(at("projects/report.txt"));
        expect((await runCycle(client, pair, false)).failures).toEqual([]);
        expect(remoteText("elsewhere/report.txt")).toBe("edited while the folder went away");
    });

    it("says that the next run uploads it when its folder is still there, or there again", async () => {
        const pair = makePair();
        await deletedOnServer(pair, "projects/report.txt");
        const res = await cycleWithEdit(pair, () => write("projects/report.txt", "edited"));
        expect(res.failures[0].error).toContain("The next run uploads your version.");
        await runCycle(client, pair, false);
        expect(remoteText("projects/report.txt")).toBe("edited");

        // The folder is gone too, but a new file of this run brings it back.
        api.files.delete(api.paths().get("projects/report.txt")!);
        for (const [fid, f] of api.folders) if (f.name === "projects") api.folders.delete(fid);
        write("projects/new.txt", "new");
        const again = await cycleWithEdit(pair, () => write("projects/report.txt", "edited once more"));
        expect(again.failures.map(f => f.error).join()).toContain("The next run uploads your version.");
        await runCycle(client, pair, false);
        expect(remoteText("projects/report.txt")).toBe("edited once more");
    });

    it("says so when another file has its name on the server now", async () => {
        const pair = makePair();
        write("other.txt", "another file");
        await deletedOnServer(pair);
        api.moveRemoteFile(api.paths().get("other.txt")!, "report.txt");
        const res = await cycleWithEdit(pair, () => write("report.txt", "edited while the name was given away"));
        const kept = res.failures.find(f => f.action.startsWith("delete-local"))!;
        expect(kept.error).toContain("Another file has this name on dosya now");
        expect(kept.error).not.toContain("The next run uploads");
        for (let i = 0; i < 2; i++) await runCycle(client, pair, false);
        expect(read("report.txt")).toBe("edited while the name was given away");
        expect(read("other.txt")).toBe("another file");
        // Renamed as the message says, both files are in sync.
        write("my report.txt", read("report.txt"));
        rmSync(at("report.txt"));
        for (let i = 0; i < 2; i++) await runCycle(client, pair, false);
        const quiet = await runCycle(client, pair, false);
        expect(quiet.plan).toEqual([]);
        expect(quiet.failures).toEqual([]);
        expect(read("report.txt")).toBe("another file");
        expect(remoteText("my report.txt")).toBe("edited while the name was given away");
    });

    it("is kept when it was confirmed with --allow-deletes", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        let done = false;
        const res = await runCycle(client, pair, false, ev => {
            if (ev.kind === "plan" && !done) { done = true; write("report.txt", "edited after confirming"); }
        }, { allowMassDelete: true });
        expect(done).toBe(true);
        expect(read("report.txt")).toBe("edited after confirming");
        expect(res.failures.length).toBe(1);
    });

    it("is kept when the server is an older one that names no upload times", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        write("other.txt", "a new file in the same run");
        // An older server does not say when a commit landed. The state is still
        // built from what the run did, not from what both sides look like now.
        const inner = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const res = await inner(input as RequestInfo, init);
            const url = input instanceof Request ? input.url : String(input);
            if (!url.endsWith("/api/sync/commit")) return res;
            const { committed_at: _drop, ...rest } = await res.json() as Record<string, unknown>;
            return new Response(JSON.stringify(rest), { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch;
        try {
            const res = await cycleWithEdit(pair, () => write("report.txt", "edited against an older server"));
            expect(res.failures.map(f => f.path)).toEqual(["report.txt"]);
            expect(read("report.txt")).toBe("edited against an older server");
        } finally {
            globalThis.fetch = inner;
        }
        const second = await runCycle(client, pair, false);
        expect(second.plan.map(a => a.kind)).toEqual(["upload-new"]);
        expect(remoteText("report.txt")).toBe("edited against an older server");
    });
});

describe("dosya sync run, twice", () => {
    it("exits non-zero and names the kept file, then uploads it and exits 0", async () => {
        const pair = makePair({ id: pairId(root, "ws_test") });
        saveSyncConfig({ pairs: [pair] });
        let onListing: (() => void) | null = null;
        const server = serveFakeSyncApi(api, path => {
            // The listing is asked for after the local folder was scanned.
            if (path === "/api/sync/snapshot") { onListing?.(); onListing = null; }
        });
        const run = () => runCli(["sync", "run"], { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test" });
        try {
            write("keep.txt", "stays");
            write("report.txt", "first draft");
            const first = await run();
            expect(first.exitCode).toBe(0);
            api.files.delete(api.paths().get("report.txt")!);

            onListing = () => write("report.txt", "edited while the run was going");
            const second = await run();
            expect(read("report.txt")).toBe("edited while the run was going");
            expect(second.stderr).toContain("report.txt");
            expect(second.stderr).toContain("kept");
            expect(second.exitCode).toBe(EXIT.PARTIAL);

            const third = await run();
            expect(third.exitCode).toBe(0);
            expect(read("report.txt")).toBe("edited while the run was going");
            expect(remoteText("report.txt")).toBe("edited while the run was going");
        } finally {
            server.stop();
        }
    }, 60_000);
});

describe("a file nobody touched", () => {
    it("is still deleted, and the run is clean", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(res.applied).toBe(1);
        expect(existsSync(at("report.txt"))).toBe(false);
        expect(cycleStatus(res)).toBe("ok");
        const after = await runCycle(client, pair, false);
        expect(after.plan).toEqual([]);
    });

    it("that the person removed meanwhile is not an error", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        const res = await cycleWithEdit(pair, () => rmSync(at("report.txt")));
        expect(res.failures).toEqual([]);
        expect(cycleStatus(res)).toBe("ok");
    });

    it("with a unicode name in a subfolder is still deleted", async () => {
        const pair = makePair();
        const rel = "Unterlagen/M\u00FCnchen \u5831\u544A.txt";
        await deletedOnServer(pair, rel);
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(existsSync(at(rel))).toBe(false);
    });
});

describe("something else took the file's place", () => {
    it("a folder at the path is kept with everything in it", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        const res = await cycleWithEdit(pair, () => {
            rmSync(at("report.txt"));
            write("report.txt/chapter-1.txt", "a folder now");
        });
        expect(read("report.txt/chapter-1.txt")).toBe("a folder now");
        expect(res.applied).toBe(0);
        expect(res.failures.length).toBe(1);
        expect(res.failures[0].error).toContain("kept");

        const second = await runCycle(client, pair, false);
        expect(second.failures).toEqual([]);
        expect(read("report.txt/chapter-1.txt")).toBe("a folder now");
        expect(remoteText("report.txt/chapter-1.txt")).toBe("a folder now");
    });

    it("an empty folder at the path is kept as well", async () => {
        const pair = makePair();
        await deletedOnServer(pair);
        await cycleWithEdit(pair, () => { rmSync(at("report.txt")); mkdirSync(at("report.txt")); });
        expect(statSync(at("report.txt")).isDirectory()).toBe(true);
    });
});

describe("a deletion that does not say which file it was planned for", () => {
    const remote: any = {};
    const record = (rel: string): SyncPairState["files"] => {
        const st = statSync(at(rel));
        return {
            r1: {
                remoteId: "r1", remoteName: rel, remoteFolderId: null, remoteSize: st.size, remoteUpdatedAt: 1, remoteVersion: 1,
                localPath: rel, localSize: st.size, localMtimeMs: st.mtimeMs, syncedAt: 1,
            },
        };
    };

    it("is checked against the record of the last sync", async () => {
        write("a.txt", "one");
        const records = record("a.txt");
        write("a.txt", "one, then edited");
        const res = await applyActions(remote, makePair(), [{ kind: "delete-local", localPath: "a.txt", remoteId: "r1", relPath: "a.txt" }], [], undefined, undefined, records);
        expect(read("a.txt")).toBe("one, then edited");
        expect(res.applied).toBe(0);
        expect(res.results.failedRemoteIds).toEqual(["r1"]);
    });

    it("still deletes the file the record describes", async () => {
        write("a.txt", "one");
        const res = await applyActions(remote, makePair(), [{ kind: "delete-local", localPath: "a.txt", remoteId: "r1", relPath: "a.txt" }], [], undefined, undefined, record("a.txt"));
        expect(existsSync(at("a.txt"))).toBe(false);
        expect(res.applied).toBe(1);
        expect(res.failures).toEqual([]);
    });

    it("the planner always says which file it means", () => {
        const plan = reconcilePlan({
            local: new Map([["a.txt", { size: 3, mtimeMs: 5, isDir: false }], ["b.txt", { size: 1, mtimeMs: 1, isDir: false }]]),
            remote: new Map([["r2", { id: "r2", name: "b.txt", folderId: null, size: 1, updatedAt: 1, version: 1, relPath: "b.txt" }]]),
            state: {
                pairId: "p", lastFullSyncAt: 0, folders: {}, permanentFailures: {},
                files: {
                    r1: { remoteId: "r1", remoteName: "a.txt", remoteFolderId: null, remoteSize: 3, remoteUpdatedAt: 1, remoteVersion: 1, localPath: "a.txt", localSize: 3, localMtimeMs: 5, syncedAt: 1 },
                    r2: { remoteId: "r2", remoteName: "b.txt", remoteFolderId: null, remoteSize: 1, remoteUpdatedAt: 1, remoteVersion: 1, localPath: "b.txt", localSize: 1, localMtimeMs: 1, syncedAt: 1 },
                },
            },
            mode: "two-way", conflictStrategy: "keep-both", localIncomplete: false,
        });
        expect(plan.actions).toEqual([{ kind: "delete-local", localPath: "a.txt", remoteId: "r1", relPath: "a.txt", expectLocal: { size: 3, mtimeMs: 5 } }]);
    });
});
