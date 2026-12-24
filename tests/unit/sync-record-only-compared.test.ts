/**
 * A record of the last sync says that the file here and the file on dosya held
 * the same bytes. It is made only for bytes this run carried over or compared.
 *
 * It used to be made for every file that was there on both sides at the end of
 * a run. A local edit that could not go up, because the server refused it or
 * because the pair only downloads, was then written down as synced: it was
 * never sent, and the next deletion on dosya took the only copy with it.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleOptions, type CycleResult } from "../../src/sync/engine";
import { reconcilePlan } from "../../src/sync/reconcile";
import { loadState } from "../../src/sync/state";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { ConflictStrategy, SyncFileRecord, SyncMode, SyncPair, SyncProgress } from "../../src/sync/types";

const MY_WORK = "my afternoon of work";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
let seq = 0;
const savedXdg = process.env.XDG_CONFIG_HOME;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_roc_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => {
    mkdirSync(dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), body);
};
function here(): Record<string, string> {
    return Object.fromEntries(readdirSync(root).sort().map(name => [name, readFileSync(at(name), "utf8")]));
}
function onDosya(): Record<string, string> {
    return Object.fromEntries([...api.paths()].sort().map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
}
const kinds = (res: CycleResult) => res.plan.map(a => a.kind);
const idOf = (rel: string) => api.paths().get(rel)!;

/** One run; `edit` happens when `when` is reported, "plan" being after the scan and the listing. */
function run(pair: SyncPair, opts: CycleOptions = { retryPermanent: true }, when?: SyncProgress["kind"], edit?: () => void): Promise<CycleResult> {
    let done = false;
    return runCycle(client, pair, false, (ev: SyncProgress) => {
        if (ev.kind === when && edit && !done) { done = true; edit(); }
    }, opts);
}
/** One cycle of `sync watch`, which does not ask again for what the server refused. */
const watchCycle = (pair: SyncPair) => run(pair, {});

function freshServer(options: Parameters<typeof startFakeSyncApi>[0] = {}): void {
    api?.stop();
    api = startFakeSyncApi(options);
    api.install();
    client = new DosyaClient(api.base, "dos_test");
}

/** keep.txt and report.txt in sync on both sides, recorded by a two-way run. */
async function synced(pair: SyncPair): Promise<void> {
    write("keep.txt", "stays");
    write("report.txt", "first draft");
    expect((await run({ ...pair, syncMode: "two-way" })).failures).toEqual([]);
}

/** Every upload gets a 403 until the returned function is called. */
function refuseUploads(): () => void {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (/\/api\/upload\/(init|file)|\/api\/sync\/manifest/.test(url)) {
            return new Response(JSON.stringify({ ok: false, error: "You may not upload here" }), { status: 403, headers: { "content-type": "application/json" } });
        }
        return inner(input, init);
    }) as typeof fetch;
    return () => { globalThis.fetch = inner; };
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-roc-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-roc-src-"));
    freshServer();
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("an edit the server refuses to take", () => {
    it("stays an edit in sync watch, and goes up when it may", async () => {
        const pair = makePair();
        await synced(pair);
        const allow = refuseUploads();
        write("report.txt", MY_WORK);
        expect((await watchCycle(pair)).failures.map(f => f.path)).toEqual(["report.txt"]);
        // Reported once; the watcher does not ask again for the same file.
        for (let i = 0; i < 2; i++) {
            const res = await watchCycle(pair);
            expect(kinds(res)).toEqual([]);
            expect(res.failures).toEqual([]);
        }
        allow();
        expect(kinds(await run(pair))).toEqual(["upload-update"]);
        expect(onDosya()).toEqual({ "keep.txt": "stays", "report.txt": MY_WORK });
        expect(kinds(await run(pair))).toEqual([]);
    });

    it("is not deleted when the file is deleted on dosya", async () => {
        const pair = makePair();
        await synced(pair);
        const allow = refuseUploads();
        write("report.txt", MY_WORK);
        await watchCycle(pair);
        await watchCycle(pair);
        api.files.delete(idOf("report.txt"));
        for (let i = 0; i < 2; i++) {
            expect(kinds(await watchCycle(pair))).toEqual([]);
            expect(here()["report.txt"]).toBe(MY_WORK);
        }
        allow();
        await run(pair);
        expect(onDosya()["report.txt"]).toBe(MY_WORK);
        expect(here()["report.txt"]).toBe(MY_WORK);
    });

    it("is kept next to a new version from dosya (keep-both)", async () => {
        const pair = makePair({ conflictStrategy: "keep-both" });
        await synced(pair);
        refuseUploads();
        write("report.txt", MY_WORK);
        await watchCycle(pair);
        await watchCycle(pair);
        api.updateRemoteFile(idOf("report.txt"), "the colleague's version");
        expect(kinds(await watchCycle(pair))).toEqual(["conflict"]);
        expect(here()).toEqual({ "keep.txt": "stays", "report (conflicted copy).txt": MY_WORK, "report.txt": "the colleague's version" });
    });
});

describe("an edit in a pair that only downloads", () => {
    for (const syncMode of ["pull", "pull-safe"] as SyncMode[]) {
        it(`${syncMode}: is not deleted when the file is deleted on dosya`, async () => {
            const pair = makePair({ syncMode });
            await synced(pair);
            write("report.txt", MY_WORK);
            const res = await run(pair);
            expect(kinds(res)).toEqual([]);
            expect(res.failures).toEqual([]);
            api.files.delete(idOf("report.txt"));
            for (let i = 0; i < 3; i++) {
                await run(pair);
                expect(here()).toEqual({ "keep.txt": "stays", "report.txt": MY_WORK });
            }
            expect(onDosya()).toEqual({ "keep.txt": "stays" });
        });

        it(`${syncMode}, keep-both: a new version from dosya does not replace it`, async () => {
            const pair = makePair({ syncMode, conflictStrategy: "keep-both" });
            await synced(pair);
            write("report.txt", MY_WORK);
            await run(pair);
            api.updateRemoteFile(idOf("report.txt"), "the colleague's version");
            const res = await run(pair);
            expect(res.conflicts).toBe(1);
            expect(here()).toEqual({ "keep.txt": "stays", "report (conflicted copy).txt": MY_WORK, "report.txt": "the colleague's version" });
            for (let i = 0; i < 2; i++) expect(kinds(await run(pair))).toEqual([]);
            expect(onDosya()).toEqual({ "keep.txt": "stays", "report.txt": "the colleague's version" });
        });

        it(`${syncMode}, keep-both: a file that was here before the pair is kept too`, async () => {
            write("report.txt", MY_WORK);
            api.addRemoteFile("report.txt", "the file on dosya");
            await run(makePair({ syncMode, conflictStrategy: "keep-both" }));
            expect(here()).toEqual({ "report (conflicted copy).txt": MY_WORK, "report.txt": "the file on dosya" });
        });
    }

    it("last-write-wins: dosya's new version still replaces it, as the mode says", async () => {
        const pair = makePair({ syncMode: "pull" });
        await synced(pair);
        write("report.txt", MY_WORK);
        await run(pair);
        api.updateRemoteFile(idOf("report.txt"), "the colleague's version");
        expect(kinds(await run(pair))).toEqual(["download-update"]);
        expect(here()["report.txt"]).toBe("the colleague's version");
    });

    it("a file that was only touched is not an edit: it goes when it is deleted on dosya", async () => {
        freshServer({ hashes: true });
        const pair = makePair({ syncMode: "pull" });
        await synced(pair);
        utimesSync(at("report.txt"), new Date(5_000_000), new Date(5_000_000));
        expect(kinds(await run(pair))).toEqual([]);
        api.files.delete(idOf("report.txt"));
        expect(kinds(await run(pair))).toEqual(["delete-local"]);
        expect(here()).toEqual({ "keep.txt": "stays" });
    });
});

describe("a server that does not say when it stored an upload", () => {
    for (const conflictStrategy of ["last-write-wins", "keep-both"] as ConflictStrategy[]) {
        it(`${conflictStrategy}: an edit made while the run ends is not taken for synced`, async () => {
            freshServer({ withoutUploadTimes: true });
            const pair = makePair({ conflictStrategy });
            write("report.txt", "first draft");
            await run(pair, {}, "finalize", () => write("report.txt", MY_WORK));
            expect(kinds(await run(pair))).toEqual(["upload-update"]);
            expect(onDosya()).toEqual({ "report.txt": MY_WORK });
            for (let i = 0; i < 2; i++) expect(kinds(await run(pair))).toEqual([]);
        });

        it(`${conflictStrategy}: a version a colleague saves while the run ends comes down`, async () => {
            freshServer({ withoutUploadTimes: true });
            const pair = makePair({ conflictStrategy });
            write("report.txt", "first draft");
            await run(pair, {}, "finalize", () => api.updateRemoteFile(idOf("report.txt"), "the colleague's version"));
            expect(kinds(await run(pair))).toEqual(["download-update"]);
            expect(here()).toEqual({ "report.txt": "the colleague's version" });
        });
    }

    it("a deletion here is still passed on once the listing was seen", async () => {
        freshServer({ withoutUploadTimes: true });
        const pair = makePair();
        await synced(pair);
        await run(pair);
        rmSync(at("report.txt"));
        expect(kinds(await run(pair))).toEqual(["delete-remote"]);
        expect(onDosya()).toEqual({ "keep.txt": "stays" });
    });
});

describe("a run that could not see everything", () => {
    const rec = (over: Partial<SyncFileRecord> = {}): SyncFileRecord => ({
        remoteId: "r1", remoteName: "a.txt", remoteFolderId: null, remoteSize: 3, remoteUpdatedAt: 100, remoteVersion: 1,
        localPath: "a.txt", localSize: 3, localMtimeMs: 100_000, syncedAt: 100, ...over,
    });
    const remoteFile = (relPath: string) => ({ id: "r1", name: relPath, folderId: null, size: 3, updatedAt: 100, version: 1, relPath });
    const localFile = { size: 3, mtimeMs: 100_000, isDir: false };
    const plan = (mode: SyncMode, sides: { local?: boolean; remote?: string }, incomplete: { localIncomplete: boolean; remoteIncomplete?: boolean }) => reconcilePlan({
        local: new Map(sides.local ? [["a.txt", localFile]] : []),
        remote: new Map(sides.remote ? [["r1", remoteFile(sides.remote)]] : []),
        state: { pairId: "p", lastFullSyncAt: 0, files: { r1: rec() }, folders: {}, permanentFailures: {} },
        mode, conflictStrategy: "last-write-wins", ...incomplete,
    });

    for (const mode of ["two-way", "push", "push-safe", "pull", "pull-safe"] as SyncMode[]) {
        it(`${mode}: keeps the record of a file that is missing here`, () => {
            // The folder it is in could not be read: it may still be there, edited or not.
            for (const remote of ["a.txt", "renamed.txt", undefined]) {
                expect(plan(mode, { remote }, { localIncomplete: true }).keepRecords, String(remote)).toEqual(["r1"]);
            }
        });

        it(`${mode}: keeps the record of a file that is missing in a listing cut short`, () => {
            for (const local of [true, false]) {
                const res = plan(mode, { local }, { localIncomplete: false, remoteIncomplete: true });
                expect([...res.keepRecords, ...res.heldBack.map(a => a.remoteId)], String(local)).toContain("r1");
                expect(res.actions).toEqual([]);
            }
        });
    }
});

describe("what a run leaves behind", () => {
    it("records an upload as the file was when it was sent, not when it was scanned", async () => {
        const pair = makePair();
        await synced(pair);
        write("report.txt", "second draft");
        // Saved once more after the scan, before the upload read it.
        await run(pair, {}, "plan", () => write("report.txt", MY_WORK));
        expect(onDosya()["report.txt"]).toBe(MY_WORK);
        const rec = loadState(pair.id).files[idOf("report.txt")];
        expect(rec.localSize).toBe(MY_WORK.length);
        expect(rec.remoteSize).toBe(MY_WORK.length);
        // So nothing is sent twice.
        expect(kinds(await run(pair))).toEqual([]);
    });

    it("is one record for a local path, whatever was renamed around it", async () => {
        const pair = makePair();
        write("keep.txt", "stays");
        write("a.txt", "the first text");
        write("b.txt", "the second, longer text");
        await run(pair);
        // b.txt was deleted here. On dosya it became c.txt, and a.txt became b.txt.
        const [a, b] = [idOf("a.txt"), idOf("b.txt")];
        rmSync(at("b.txt"));
        api.moveRemoteFile(b, "c.txt");
        api.moveRemoteFile(a, "b.txt");

        // c.txt cannot be fetched in the run that moves a.txt to the name b.txt had here.
        const bytes = api.objects.get(b)!;
        api.objects.delete(b);
        expect((await run(pair)).failures.map(f => f.path)).toEqual(["c.txt"]);
        expect(Object.values(loadState(pair.id).files).map(r => [r.remoteId, r.localPath])).toContainEqual([a, "b.txt"]);
        expect(Object.values(loadState(pair.id).files).filter(r => r.localPath === "b.txt")).toHaveLength(1);

        api.objects.set(b, bytes);
        await run(pair);
        const both = { "keep.txt": "stays", "b.txt": "the first text", "c.txt": "the second, longer text" };
        expect(onDosya()).toEqual(both);
        expect(here()).toEqual(both);
        expect(kinds(await run(pair))).toEqual([]);
    });

    describe("two files with the same content, renamed on dosya", () => {
        /** a.txt and b.txt, equal and in sync; their server ids. */
        async function twins(pair: SyncPair): Promise<[string, string]> {
            freshServer({ hashes: true });
            write("keep.txt", "stays");
            write("a.txt", "the same text");
            write("b.txt", "the same text");
            expect((await run({ ...pair, syncMode: "two-way" })).failures).toEqual([]);
            return [idOf("a.txt"), idOf("b.txt")];
        }
        const equalFiles = (...names: string[]) => Object.fromEntries([...names.map(name => [name, "the same text"]), ["keep.txt", "stays"]]);

        for (const syncMode of ["two-way", "pull", "pull-safe"] as SyncMode[]) {
            it(`${syncMode}: one takes the name the other one had: both get their new name here, and nothing is deleted on dosya`, async () => {
                const pair = makePair({ syncMode });
                const [a, b] = await twins(pair);
                api.moveRemoteFile(b, "c.txt");
                api.moveRemoteFile(a, "b.txt");
                for (let i = 0; i < 3; i++) await run(pair);
                const res = await run(pair);
                expect(kinds(res)).toEqual([]);
                expect(res.failures).toEqual([]);
                expect([idOf("b.txt"), idOf("c.txt")]).toEqual([a, b]);
                expect(onDosya()).toEqual(equalFiles("b.txt", "c.txt"));
                expect(here()).toEqual(onDosya());
            });
        }

        for (const syncMode of ["two-way", "push", "push-safe", "pull", "pull-safe"] as SyncMode[]) {
            it(`${syncMode}: they swap their names: there is nothing to do, and each record names the file under its name`, async () => {
                const pair = makePair({ syncMode });
                const [a, b] = await twins(pair);
                api.moveRemoteFile(b, "swap.txt");
                api.moveRemoteFile(a, "b.txt");
                api.moveRemoteFile(b, "a.txt");
                for (let i = 0; i < 2; i++) {
                    const res = await run(pair);
                    expect(kinds(res)).toEqual([]);
                    expect(res.failures).toEqual([]);
                }
                const files = loadState(pair.id).files;
                expect([files[a].localPath, files[b].localPath]).toEqual(["b.txt", "a.txt"]);
            });
        }

        it("push: each stays in sync with its own copy here, whose name does not change", async () => {
            const pair = makePair({ syncMode: "push" });
            const [a, b] = await twins(pair);
            api.moveRemoteFile(b, "c.txt");
            api.moveRemoteFile(a, "b.txt");
            for (let i = 0; i < 2; i++) expect(kinds(await run(pair))).toEqual([]);
            write("a.txt", "edited here");
            await run(pair);
            const res = await run(pair);
            expect(kinds(res)).toEqual([]);
            expect(res.failures).toEqual([]);
            expect(onDosya()).toEqual({ ...equalFiles("c.txt"), "b.txt": "edited here" });
        });
    });
});
