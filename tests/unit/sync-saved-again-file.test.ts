/**
 * A file with a new time but its old bytes is an old copy: restored from a
 * backup, copied, checked out again. When its file was replaced on dosya in
 * the meantime, it used to count as the later edit and went over the new file.
 *
 * The other way round, an edit that was never uploaded is not dropped for the
 * file that replaced it.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import { pairId, saveSyncConfig } from "../../src/sync/config";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { cycleStatus, exitCodeForStatuses } from "../../src/sync/outcome";
import { loadState, saveState } from "../../src/sync/state";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi, type FakeSyncApiOptions } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";
import type { ConflictStrategy, SyncMode, SyncPair } from "../../src/sync/types";

// Some cases start the real CLI; on a loaded machine that alone can pass the 5 s default.
setDefaultTimeout(60_000);

const OLD = "the old text";
const THEIRS = "the colleague's new report";
const SAME_SIZE = "a text as long as the old one, not".slice(0, OLD.length);

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
const savedXdg = process.env.XDG_CONFIG_HOME;

const makePair = (syncMode: SyncMode = "two-way", conflictStrategy: ConflictStrategy = "last-write-wins"): SyncPair => ({
    id: pairId(root, `ws_test:${syncMode}`), local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
    syncMode, conflictStrategy, excludes: [], pollIntervalMs: 15000,
});
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => writeFileSync(at(rel), body);
/** A new time, the same bytes. The server's clock starts in 1970, so this is the later side. */
const touch = (rel: string, seconds = Date.now() / 1000 + 5) => utimesSync(at(rel), seconds, seconds);
const here = () => Object.fromEntries(readdirSync(root).sort().map(rel => [rel, readFileSync(at(rel), "utf8")]));
const onDosya = () => Object.fromEntries([...api.paths()].sort().map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
const run = (pair: SyncPair): Promise<CycleResult> => runCycle(client, pair, false, undefined, { retryPermanent: true });
const exitCode = (res: CycleResult) => exitCodeForStatuses([cycleStatus(res)]);

function server(options: FakeSyncApiOptions = { hashes: true }): void {
    api?.stop();
    api = startFakeSyncApi(options);
    api.install();
    client = new DosyaClient(api.base, "dos_test");
}
/** report.txt and keep.txt in sync, and listed once more, so that the server's checksums are known. */
async function synced(pair: SyncPair): Promise<void> {
    write("keep.txt", "stays");
    write("report.txt", OLD);
    for (let i = 0; i < 2; i++) expect((await run({ ...pair, syncMode: "two-way" })).failures).toEqual([]);
}
async function expectQuiet(pair: SyncPair): Promise<void> {
    for (let i = 0; i < 2; i++) {
        const res = await run(pair);
        expect([res.plan, res.failures, res.diverged]).toEqual([[], [], []]);
        expect(exitCode(res)).toBe(EXIT.OK);
    }
}
/** State as an earlier version wrote it. */
function withoutChecksums(pair: SyncPair): void {
    const state = loadState(pair.id);
    for (const rec of Object.values(state.files)) delete rec.sha256;
    saveState(state);
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-saf-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-saf-src-"));
    server();
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

/** With checksums; a record from before they were kept; a server without any. */
const KNOWLEDGE = ["checksums", "older record", "no checksums"] as const;
async function syncedKnowing(pair: SyncPair, what: typeof KNOWLEDGE[number]): Promise<void> {
    if (what === "no checksums") server({});
    await synced(pair);
    if (what === "older record") withoutChecksums(pair);
}

describe("only touched here, and replaced on dosya", () => {
    for (const syncMode of ["push", "push-safe"] as const) {
        for (const what of KNOWLEDGE) {
            it(`${syncMode}, ${what}: the old copy stays off dosya, and every run says that the two differ`, async () => {
                const pair = makePair(syncMode);
                await syncedKnowing(pair, what);
                const id = api.replaceRemoteFile("report.txt", THEIRS);
                touch("report.txt");
                for (let i = 0; i < 3; i++) {
                    const res = await run(pair);
                    expect(res.plan).toEqual([]);
                    expect(res.diverged).toEqual([{ remoteId: id, relPath: "report.txt" }]);
                    expect(exitCode(res)).toBe(EXIT.PARTIAL);
                }
                expect(onDosya()["report.txt"]).toBe(THEIRS);

                write("report.txt", "work done here after that");
                await run(pair);
                await expectQuiet(pair);
                expect(onDosya()["report.txt"]).toBe("work done here after that");
            });
        }

        it(`${syncMode}: an edit of the same size is an edit, and goes up`, async () => {
            const pair = makePair(syncMode);
            await synced(pair);
            const id = api.replaceRemoteFile("report.txt", THEIRS);
            write("report.txt", SAME_SIZE);
            await run(pair);
            await expectQuiet(pair);
            expect(onDosya()["report.txt"]).toBe(SAME_SIZE);
            expect(api.files.get(id)?.current_version).toBe(2);
        });
    }

    for (const strategy of ["last-write-wins", "keep-both"] as const) {
        for (const what of KNOWLEDGE) {
            it(`two-way, ${strategy}, ${what}: the new file arrives and stays on dosya`, async () => {
                const pair = makePair("two-way", strategy);
                await syncedKnowing(pair, what);
                api.replaceRemoteFile("report.txt", THEIRS);
                touch("report.txt");
                for (let i = 0; i < 2; i++) await run(pair);
                await expectQuiet(pair);
                // Without a checksum it could be an edit, so it is kept too.
                const kept: Record<string, string> = what === "checksums" ? {} : { "report (conflicted copy).txt": OLD };
                expect(here()).toEqual({ "keep.txt": "stays", ...kept, "report.txt": THEIRS });
                expect(onDosya()).toEqual(here());
            });
        }

        it(`two-way, ${strategy}: a new version of the same file is not undone by the old copy either`, async () => {
            const pair = makePair("two-way", strategy);
            await synced(pair);
            api.updateRemoteFile(api.paths().get("report.txt")!, THEIRS);
            touch("report.txt");
            await run(pair);
            await expectQuiet(pair);
            expect(here()).toEqual({ "keep.txt": "stays", "report.txt": THEIRS });
            expect(onDosya()).toEqual(here());
        });
    }

    for (const syncMode of ["pull", "pull-safe"] as const) {
        it(`${syncMode}, keep-both: the new version is downloaded, and no copy is made of a text nobody edited`, async () => {
            for (const change of ["updated", "replaced"]) {
                rmSync(at("report.txt"), { force: true });
                server();
                const pair = { ...makePair(syncMode, "keep-both"), id: pairId(root, change) };
                await synced(pair);
                if (change === "updated") api.updateRemoteFile(api.paths().get("report.txt")!, THEIRS);
                else api.replaceRemoteFile("report.txt", THEIRS);
                touch("report.txt");
                await run(pair);
                await expectQuiet(pair);
                expect(here()).toEqual({ "keep.txt": "stays", "report.txt": THEIRS });
            }
        });
    }
});

describe("edited here, and replaced on dosya after that", () => {
    for (const syncMode of ["two-way", "pull", "pull-safe"] as const) {
        for (const edit of ["my edit, never uploaded", SAME_SIZE]) {
            it(`${syncMode}, last-write-wins: the new file arrives, and "${edit}" is kept next to it`, async () => {
                const pair = makePair(syncMode);
                await synced(pair);
                write("report.txt", edit);
                touch("report.txt", 500); // the server's clock starts at 1000
                api.replaceRemoteFile("report.txt", THEIRS);
                await run(pair);
                await run(pair);
                await expectQuiet(pair);
                expect(here()).toEqual({ "keep.txt": "stays", "report (conflicted copy).txt": edit, "report.txt": THEIRS });
                expect<string | undefined>(onDosya()["report (conflicted copy).txt"]).toBe(syncMode === "two-way" ? edit : undefined);
            });
        }
    }

    it("the later edit still goes up as a new version (two-way, last-write-wins)", async () => {
        const pair = makePair();
        await synced(pair);
        const id = api.replaceRemoteFile("report.txt", THEIRS);
        write("report.txt", SAME_SIZE);
        await run(pair);
        await expectQuiet(pair);
        expect(onDosya()).toEqual({ "keep.txt": "stays", "report.txt": SAME_SIZE });
        expect(api.files.get(id)?.current_version).toBe(2);
    });
});

describe("uploaded again with the same bytes, and dosya is still hashing it", () => {
    for (const syncMode of ["push", "push-safe"] as const) {
        it(`${syncMode}: nothing is said until the two can be compared`, async () => {
            for (const text of [OLD, SAME_SIZE]) {
                const stillHashing = new Set<string>();
                server({ hashes: true, stillHashing });
                const pair = { ...makePair(syncMode), id: pairId(root, text) };
                await synced(pair);
                const id = api.replaceRemoteFile("report.txt", text);
                stillHashing.add(id);
                await expectQuiet(pair);

                stillHashing.clear();
                if (text === OLD) await expectQuiet(pair);
                else expect((await run(pair)).diverged).toEqual([{ remoteId: id, relPath: "report.txt" }]);
                expect(onDosya()["report.txt"]).toBe(text);
            }
        });
    }
});

describe("edited between the look at the folder and the look at the file", () => {
    it("the edit is not remembered as the text both sides had", async () => {
        const pair = makePair("push");
        await synced(pair);
        withoutChecksums(pair);
        const old = api.paths().get("report.txt")!;
        api.replaceRemoteFile("report.txt", "x".repeat(OLD.length));
        await runCycle(client, pair, false, ev => {
            if (ev.kind === "snapshot") { write("report.txt", SAME_SIZE); touch("report.txt"); }
        }, { retryPermanent: true });
        expect(loadState(pair.id).files[old].localPath).toBe("report.txt");
        expect(loadState(pair.id).files[old].sha256).toBeUndefined();
    });
});

describe("a file that stays different is not read again by every scheduled run", () => {
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["unchanged", "touched"])("push, %s here", async how => {
        const pair = makePair("push");
        await synced(pair);
        if (how === "unchanged") withoutChecksums(pair);
        saveSyncConfig({ pairs: [pair] });
        const http = serveFakeSyncApi(api);
        const sync = async () => (await runCli(["sync", "run"], { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: http.url, DOSYA_API_KEY: "dos_test" })).exitCode;
        try {
            api.replaceRemoteFile("report.txt", SAME_SIZE);
            if (how === "touched") touch("report.txt");
            expect(await sync()).toBe(EXIT.PARTIAL);
            // Closed, so it cannot be read. What it holds is known all the
            // same: the text it had is recognised when it comes back.
            chmodSync(at("report.txt"), 0o000);
            expect(await sync()).toBe(EXIT.PARTIAL);
            api.replaceRemoteFile("report.txt", OLD);
            expect(await sync()).toBe(EXIT.OK);
        } finally {
            chmodSync(at("report.txt"), 0o644);
            http.stop();
        }
    });
});
