/**
 * Two files that stay different, because a name is taken on one of the two
 * sides: what every run says about them has to be true, and `sync watch` says
 * it once and not in every cycle.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import { pairId, saveSyncConfig } from "../../src/sync/config";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { cycleStatus, exitCodeForStatuses, perFileResults } from "../../src/sync/outcome";
import { describeSkippedSensitive } from "../../src/sync/sensitive-sync";
import { watchReport } from "../../src/sync/watch";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";
import type { ConflictStrategy, SyncMode, SyncPair } from "../../src/sync/types";

// Some cases start the real CLI; on a loaded machine that alone can pass the 5 s default.
setDefaultTimeout(60_000);

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
const savedXdg = process.env.XDG_CONFIG_HOME;

const makePair = (syncMode: SyncMode = "two-way", conflictStrategy: ConflictStrategy = "last-write-wins"): SyncPair => ({
    id: pairId(root, "ws_test:"), local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
    syncMode, conflictStrategy, excludes: [], pollIntervalMs: 15000,
});
const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
};
const here = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name)).sort().map(full => [full.slice(root.length + 1), readFileSync(full, "utf8")]));
const onDosya = () => Object.fromEntries([...api.paths()].sort().map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
const run = (pair: SyncPair, dryRun = false): Promise<CycleResult> => runCycle(client, pair, dryRun, undefined, { retryPermanent: true });
const exitCode = (res: CycleResult) => exitCodeForStatuses([cycleStatus(res)]);
const move = (from: string, to: string) => api.moveRemoteFile(api.paths().get(from)!, to);
/** These files in sync on both sides, whatever the pair's mode is. */
async function synced(pair: SyncPair, files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) write(rel, body);
    for (let i = 0; i < 2; i++) expect((await run({ ...pair, syncMode: "two-way" })).failures).toEqual([]);
}
async function cli(...args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const http = serveFakeSyncApi(api);
    try {
        return await runCli(args, { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: http.url, DOSYA_API_KEY: "dos_test" });
    } finally {
        http.stop();
    }
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-ldf-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-ldf-src-"));
    api = startFakeSyncApi({ hashes: true });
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

describe("push: a folder renamed on dosya, and a new one with other files of the same names", () => {
    const names = Array.from({ length: 12 }, (_, i) => `IMG_${1000 + i}.jpg`);
    async function twoFolders(pair: SyncPair): Promise<void> {
        await synced(pair, Object.fromEntries(names.map(n => [`photos/${n}`, `picture ${n}`])));
        for (const n of names) move(`photos/${n}`, `photos 2023/${n}`);
        for (const n of names) api.addRemoteFile(`photos/${n}`, `quite another picture ${n}`);
    }

    for (const syncMode of ["push", "push-safe"] as const) {
        it(`${syncMode}: one line sums it up, and nothing is called a failure`, async () => {
            const pair = makePair(syncMode);
            await twoFolders(pair);
            saveSyncConfig({ pairs: [pair] });
            for (let i = 0; i < 2; i++) {
                const res = await cli("sync", "run");
                expect(res.exitCode).toBe(EXIT.PARTIAL);
                expect(res.stdout).toContain("applied 0, 0 conflict(s), 0 failure(s)");
                const lines = res.stderr.split("\n").filter(l => l.includes("IMG_"));
                expect(lines.length).toBe(1);
                expect(lines[0]).toContain("12 new files on dosya have the old name of a file that was renamed there");
                expect(lines[0]).toContain("(+7 more)");
            }
            const json = JSON.parse((await cli("sync", "run", "--json")).stdout)[0];
            expect(json.remote_changed_not_downloaded.length).toBe(12);
            expect(json.failures).toEqual([]);
        });
    }

    it("sync watch does not repeat it", async () => {
        const pair = makePair("push");
        await twoFolders(pair);
        const report = watchReport(pair.id);
        for (let i = 0; i < 5; i++) expect(report(await run(pair))).toEqual({ out: [], err: [] });
    });

    it("the files here still go up, as the renamed ones", async () => {
        const pair = makePair("push");
        await twoFolders(pair);
        write("photos/IMG_1000.jpg", "retouched");
        const res = await run(pair);
        expect(perFileResults(res.plan, res.failures)).toEqual([{ action: "upload-update", path: "photos 2023/IMG_1000.jpg", status: "done" }]);
        expect([onDosya()["photos 2023/IMG_1000.jpg"], onDosya()["photos/IMG_1000.jpg"]]).toEqual(["retouched", "quite another picture IMG_1000.jpg"]);
    });
});

describe("what sync watch prints", () => {
    const base: CycleResult = {
        plan: [], applied: 0, conflicts: 0, failures: [], heldBack: { count: 0, reason: null, actions: [] },
        skippedSensitive: [], unreadable: [], diverged: [], skippedLocal: [], newlyIgnored: [], locked: { folders: [], waiting: 0 }, localEdits: { paths: [], keepBoth: false }, settingsOnDosya: [],
    };
    const pending = (path: string) => ({ action: `name-in-use ${path}`, path, pending: true as const, error: "the name is taken" });

    it("a lasting notice once, again when it changes, and again after it was gone", () => {
        const report = watchReport("p1");
        const [a, b] = [{ ...base, failures: [pending("a.txt")] }, { ...base, failures: [pending("a.txt"), pending("b.txt")] }];
        expect(report(a)).toEqual({ out: ["[p1] applied 0, 1 not synced"], err: ["  not synced: name-in-use a.txt: the name is taken"] });
        expect(report(a)).toEqual({ out: [], err: [] });
        expect(report(b).err.length).toBe(2);
        expect(report({ ...b, failures: [...b.failures].reverse() })).toEqual({ out: [], err: [] });
        expect(report(base)).toEqual({ out: [], err: [] });
        expect(report(a).err.length).toBe(1);
    });

    it("work and real failures every time", () => {
        const report = watchReport("p1");
        const failed = { ...base, applied: 2, failures: [pending("a.txt"), { action: "upload-new x", path: "x", error: "HTTP 500" }] };
        expect(report(failed)).toEqual({
            out: ["[p1] applied 2, 1 failure(s), 1 not synced"],
            err: ["  failed: upload-new x: HTTP 500", "  not synced: name-in-use a.txt: the name is taken"],
        });
        expect(report(failed)).toEqual({ out: ["[p1] applied 2, 1 failure(s)"], err: ["  failed: upload-new x: HTTP 500"] });
        expect(report({ ...base, applied: 1, conflicts: 1 })).toEqual({ out: ["[p1] applied 1, 1 conflict(s)"], err: [] });
    });

    it("held deletions once per change, and files that are ignored now", () => {
        const report = watchReport("p1");
        const held = { ...base, heldBack: { count: 3, reason: "mass-delete" as const, actions: [] } };
        expect(report(held).err.length).toBe(1);
        expect(report(held).err).toEqual([]);
        expect(report({ ...base, newlyIgnored: ["a.txt"] }).err[0]).toStartWith("[p1] 1 file that was synced before is now ignored: a.txt.");
    });
});

describe("the outcome of each file", () => {
    it("push: an upload that worked is done, also when its old name went to another synced file", async () => {
        for (const syncMode of ["push", "push-safe"] as const) {
            const notice = { action: "name-in-use a.txt", path: "a.txt", pending: true as const, error: "taken" };
            const plan = [{ kind: "upload-update" as const, relPath: "old/a.txt", localPath: "a.txt", folderId: null, remoteId: "f1" }];
            expect(perFileResults(plan, [notice])[0].status, syncMode).toBe("done");
            expect(perFileResults(plan, [{ ...notice, action: "renamed-on-dosya a.txt" }])[0].status).toBe("done");
            expect(perFileResults(plan, [{ ...notice, action: "upload-update old/a.txt" }])[0].status).toBe("failed");
        }
    });
});

describe("advice about a taken name", () => {
    for (const strategy of ["last-write-wins", "keep-both"] as const) {
        for (const syncMode of ["two-way", "pull"] as const) {
            it(`${syncMode}, ${strategy}: files renamed in a chain settle by themselves, and nobody is asked to do anything`, async () => {
                const pair = makePair(syncMode, strategy);
                await synced(pair, { "log.1": "first", "log.2": "second", "log.3": "third" });
                for (const n of [3, 2, 1]) move(`log.${n}`, `log.${n + 1}`);
                api.addRemoteFile("log.1", "newest");
                let runs = 0;
                for (; runs < 5; runs++) {
                    const res = await run(pair);
                    if (exitCode(res) === EXIT.OK) break;
                    for (const f of res.failures) {
                        expect(f.pending).toBe(true);
                        expect(f.error).toContain("You do not have to do anything.");
                        expect(f.error).not.toMatch(/Rename|Move the/);
                    }
                }
                expect(runs).toBeLessThan(5);
                expect(here()).toEqual({ "log.1": "newest", "log.2": "first", "log.3": "second", "log.4": "third" });
                expect(onDosya()).toEqual(here());
            });
        }
    }

    it("the file in the way has gone to a protected place: it does not move away, so the advice stays", async () => {
        const pair = makePair();
        await synced(pair, { "tasks.json": "the old tasks", "other.json": "other tasks, renamed" });
        move("tasks.json", ".vscode/tasks.json");
        move("other.json", "tasks.json");
        await run(pair);
        for (let i = 0; i < 2; i++) {
            const [notice] = (await run(pair)).failures;
            expect(notice.error).toContain("Rename or move the local tasks.json to let the rename through.");
        }
    });

    it("two files that swapped names do need a hand", async () => {
        const pair = makePair();
        await synced(pair, { "a.txt": "text of a", "b.txt": "text of b, longer" });
        move("a.txt", "swap.txt");
        move("b.txt", "a.txt");
        move("swap.txt", "b.txt");
        for (let i = 0; i < 2; i++) {
            const res = await run(pair);
            expect(res.failures.length).toBe(2);
            for (const f of res.failures) expect(f.error).toContain("to let the rename through");
        }
    });

    it("a push names the file that was not uploaded, and what it says works", async () => {
        const pair = makePair("push");
        await synced(pair, { "report.txt": "the report" });
        move("report.txt", "notes.txt");
        write("notes.txt", "my notes");
        const [notice] = (await run(pair)).failures;
        expect(notice.error).toBe("notes.txt was not uploaded: another file has this name on dosya. Neither was changed. Rename the one on this computer to upload it as well.");
    });
});

describe("a new file whose name stays taken, because the old one went to a protected place", () => {
    for (const [syncMode, strategy] of [["two-way", "last-write-wins"], ["two-way", "keep-both"], ["pull", "last-write-wins"]] as const) {
        it(`${syncMode}, ${strategy}: named once as not downloaded, then listed with the skipped path, exit 0`, async () => {
            const pair = makePair(syncMode, strategy);
            await synced(pair, { "tasks.json": "the old tasks", "keep.txt": "k" });
            move("tasks.json", ".vscode/tasks.json");
            api.addRemoteFile("tasks.json", "a new list of tasks");

            const first = await run(pair);
            expect(exitCode(first)).toBe(EXIT.ERROR);
            const waiting = first.failures.find(f => f.action === "download tasks.json")!;
            expect(waiting.pending).toBe(true);
            expect(waiting.error).toContain("tasks.json on this computer is .vscode/tasks.json on dosya now");
            expect(waiting.error).not.toContain("next run");

            for (let i = 0; i < 3; i++) {
                const [dry, res] = [await run(pair, true), await run(pair)];
                expect(dry.plan).toEqual([]);
                expect([res.plan, res.failures]).toEqual([[], []]);
                expect(exitCode(res)).toBe(EXIT.OK);
                const note = describeSkippedSensitive(res.skippedSensitive, pair.id)!;
                expect(note).toContain("skipped 1 sensitive path from the server (can run code or grant access): .vscode/tasks.json.");
                expect(note).toContain("Not downloaded either, because the file here still has the name: tasks.json (that file is .vscode/tasks.json on dosya now).");
            }
            expect(here()).toEqual({ "keep.txt": "k", "tasks.json": "the old tasks" });

            // Once the pair allows it, both arrive.
            await run({ ...pair, allowSensitive: true });
            const last = await run({ ...pair, allowSensitive: true });
            expect([last.plan, last.failures]).toEqual([[], []]);
            expect(here()).toEqual({ ".vscode/tasks.json": "the old tasks", "keep.txt": "k", "tasks.json": "a new list of tasks" });
        });
    }
});
