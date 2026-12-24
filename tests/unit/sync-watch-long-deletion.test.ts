/**
 * A watch runs when its folder gets quiet, and after a longest wait when it
 * does not: one file that is written all the time held up everything else.
 * A run in the middle of a long deletion sees a slice of it, and every slice
 * is small enough for the mass-delete guard. So such a run deletes only what
 * the run before it saw missing as well.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, utimesSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { pairId } from "../../src/sync/config";
import type { WatchWait } from "../../src/sync/watch";
import type { SyncPair } from "../../src/sync/types";

setDefaultTimeout(60_000);

const WS = "ws_long";
const WAIT: WatchWait = { quietMs: 250, longestMs: 700, mostMs: 700 };
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
let root: string;
let logFile: string;
let watcher: ReturnType<typeof Bun.spawn> | null = null;
let noise: ReturnType<typeof setInterval> | null = null;

beforeAll(() => { api = startFakeSyncApi(); api.install(); server = serveFakeSyncApi(api); });
afterAll(() => { server.stop(); api.stop(); });
beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-long-")));
    root = join(base, "docs");
    logFile = join(base, "watch.log");
    mkdirSync(root);
    mkdirSync(join(base, "run"));
    mkdirSync(join(base, "xdg", "dosya", "sync"), { recursive: true });
    api.files.clear();
    api.folders.clear();
});
afterEach(async () => {
    if (noise) clearInterval(noise);
    noise = null;
    watcher?.kill("SIGKILL");
    await watcher?.exited;
    watcher = null;
    rmSync(base, { recursive: true, force: true });
});

const name = (i: number) => `f${String(i).padStart(3, "0")}.txt`;
const onDosya = () => [...api.files.values()].filter(f => /^f\d/.test(f.name)).length;
const here = () => readdirSync(root).filter(f => /^f\d/.test(f)).length;
const said = () => existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
const runs = () => server.requests.filter(r => r === "GET /api/sync/snapshot").length;
async function until(what: () => boolean, ms = 25_000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (what()) return true;
    return what();
}
/** A watch that has carried `count` files over. */
async function watching(count: number, more: Partial<SyncPair> = {}, wait = WAIT): Promise<void> {
    for (let i = 0; i < count; i++) writeFileSync(join(root, name(i)), `file ${i}`);
    const pair: SyncPair = {
        id: pairId(root, `${WS}:`), local: root, remoteWorkspaceId: WS, remoteFolderId: null, syncMode: "two-way",
        conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 600_000, ...more,
    };
    const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: join(base, "xdg"), DOSYA_API_BASE: server.url, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
    const start = (mode: SyncPair["syncMode"]) => {
        writeFileSync(join(base, "xdg", "dosya", "sync", "config.json"), JSON.stringify({ pairs: [{ ...pair, syncMode: mode }] }));
        watcher = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../helpers/watch-fast.ts"), JSON.stringify({ ...pair, syncMode: mode }), JSON.stringify(wait)],
            { env, stdout: Bun.file(logFile), stderr: "inherit", cwd: join(base, "run") });
    };
    start(pair.syncMode.startsWith("pull") ? "two-way" : pair.syncMode);
    expect(await until(() => onDosya() === count && said().includes("Press Ctrl+C"))).toBe(true);
    if (pair.syncMode.startsWith("pull")) {
        watcher!.kill("SIGKILL");
        await watcher!.exited;
        rmSync(logFile);
        start(pair.syncMode);
        expect(await until(() => said().includes("Press Ctrl+C"))).toBe(true);
    }
    await Bun.sleep(800); // events of the start
}
const write = (every: number) => {
    let n = 0;
    noise = setInterval(() => writeFileSync(join(root, "busy.log"), `line ${n++}`), every);
};

describe("a folder that does not get quiet", () => {
    it.each(["last-write-wins", "keep-both"] as const)("a long deletion is judged as one (%s)", async conflictStrategy => {
        await watching(100, { conflictStrategy });
        const before = runs();
        let least = 100;
        for (let i = 0; i < 90; i++) { rmSync(join(root, name(i))); await Bun.sleep(50); least = Math.min(least, onDosya()); }
        expect(runs() - before).toBeGreaterThan(2); // it did run in the middle
        await Bun.sleep(2500);
        expect([least, onDosya()]).toEqual([100, 100]);
        // The guard has the last word, and the files are not copied back.
        expect(here()).toBe(10);
    });

    it("the same for files that disappear from dosya, in a pair that only downloads", async () => {
        await watching(100, { syncMode: "pull" });
        write(60);
        const before = runs();
        for (const file of [...api.files.values()].filter(f => /^f\d/.test(f.name)).slice(0, 90)) { api.files.delete(file.id); await Bun.sleep(50); }
        await Bun.sleep(2500);
        expect(runs() - before).toBeGreaterThan(3);
        expect(here()).toBe(100);
    });

    it("everything else is synced while one file is written all the time, a few deletions too", async () => {
        await watching(30);
        write(60);
        await Bun.sleep(300);
        writeFileSync(join(root, "new.txt"), "new");
        for (let i = 0; i < 10; i++) rmSync(join(root, name(i)));
        expect(await until(() => onDosya() === 20 && [...api.files.values()].some(f => f.name === "new.txt"), 10_000)).toBe(true);
        expect(noise).not.toBeNull();
        expect(said()).not.toContain("still");
    });

    it("deletions that never settle are judged after a while all the same", async () => {
        await watching(400, {}, { quietMs: 250, longestMs: 300, mostMs: 300 });
        let gone = 0;
        noise = setInterval(() => { if (gone < 190) rmSync(join(root, name(gone++)), { force: true }); }, 60);
        expect(await until(() => onDosya() < 400, 11_000)).toBe(true);
        expect(gone).toBeLessThan(190); // it was still going on
        expect(gone).toBeGreaterThan(30); // and it did wait
    });

    it("waits longer each time, so a file that never rests is not uploaded every few seconds", async () => {
        await watching(3, {}, { quietMs: 250, longestMs: 400, mostMs: 60_000 });
        const before = runs();
        write(60);
        await Bun.sleep(6500); // after 0.4, 1.2, 2.8 and 6 seconds
        const busy = runs() - before;
        expect(busy).toBeGreaterThan(1);
        expect(busy).toBeLessThan(7);
    });
});

describe("what starts a run", () => {
    it("nothing in an ignored folder does, and a changed .dosyaignore counts at once", async () => {
        mkdirSync(join(root, "build"));
        mkdirSync(join(root, "late"));
        await watching(3, { excludes: ["build/"] });
        let before = runs();
        for (let i = 0; i < 15; i++) { writeFileSync(join(root, "build", "out.js"), `${i}`); await Bun.sleep(80); }
        await Bun.sleep(600);
        expect(runs() - before).toBe(0);
        // Windows names the folder itself too when something in it changes.
        utimesSync(join(root, "build"), new Date(), new Date());
        await Bun.sleep(1000);
        expect(runs() - before).toBe(0);

        writeFileSync(join(root, ".dosyaignore"), "late/\n");
        expect(await until(() => runs() > before)).toBe(true);
        await Bun.sleep(1200);
        before = runs();
        for (let i = 0; i < 15; i++) { writeFileSync(join(root, "late", "out.js"), `${i}`); await Bun.sleep(80); }
        await Bun.sleep(600);
        expect(runs() - before).toBe(0);
        expect([...api.files.values()].some(f => f.name === "out.js")).toBe(false);
    });
});
