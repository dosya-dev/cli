/**
 * A background sync ends with what it runs on. Logging out or uninstalling
 * ends the process, and a pair that is removed is not synced any more, also
 * when a run for it is under way. A pair that is added again starts afresh.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { pairId } from "../../src/sync/config";

// Each case starts the real CLI several times and waits for its watcher.
setDefaultTimeout(60_000);

const WS = "ws_ends";
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
let root: string;
let dir: string;
let syncDir: string;
/** Seen by the server before each request is answered. */
let before: ((path: string, method: string) => Response | void | Promise<Response | void>) | null = null;
/** Every process a case started in the background. */
const pids = new Set<number>();

beforeAll(() => {
    api = startFakeSyncApi();
    api.install();
    server = serveFakeSyncApi(api, (path, method) => before?.(path, method));
});
afterAll(() => { server.stop(); api.stop(); });
beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-ends-")));
    root = join(base, "docs");
    dir = join(base, "xdg", "dosya");
    syncDir = join(dir, "sync");
    mkdirSync(root);
    mkdirSync(join(base, "run"));
    mkdirSync(syncDir, { recursive: true });
    api.files.clear();
    storeKey();
});
afterEach(async () => {
    before = null;
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* ended by itself */ }
    pids.clear();
    rmSync(base, { recursive: true, force: true });
});

const storeKey = () => writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "dos_stored", api_base: server.url }), { mode: 0o600 });
const env = (more: Record<string, string> = {}) => ({ XDG_CONFIG_HOME: join(base, "xdg"), HOME: base, DOSYA_API_BASE: server.url, ...more });
const dosya = (args: string[], more: Record<string, string> = {}) =>
    runCli(args, env(more), { cwd: join(base, "run"), unsetEnv: more.DOSYA_API_KEY ? [] : ["DOSYA_API_KEY"] });

const listFile = () => join(syncDir, "config.json");
const pairs = (): Record<string, unknown>[] => existsSync(listFile()) ? JSON.parse(readFileSync(listFile(), "utf8")).pairs : [];
function addPair(syncMode = "two-way", local = root): string {
    const id = pairId(local, `${WS}:`);
    writeFileSync(listFile(), JSON.stringify({
        pairs: [...pairs(), {
            id, local, remoteWorkspaceId: WS, remoteFolderId: null, syncMode,
            conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 5000,
        }],
    }));
    return id;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 20_000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (what()) return true;
    return what();
}
const onDosya = (name: string) => [...api.files.values()].some(f => f.name === name);
/** What a pair last synced. */
const recordOf = (id: string) => join(syncDir, "state", `${id}.json`);
const watchLog = () => readFileSync(join(syncDir, "watch.log"), "utf8");

async function startWatcher(more: Record<string, string> = {}): Promise<number> {
    const r = await dosya(["sync", "watch", "--daemon"], more);
    const pid = Number(/Watching in the background \(pid (\d+)\)/.exec(r.stdout)?.[1]);
    if (pid) pids.add(pid);
    expect(r.exitCode).toBe(0);
    return pid;
}
/** A watcher that has carried `first.txt` over and waits for the next change. */
async function watching(more: Record<string, string> = {}): Promise<number> {
    writeFileSync(join(root, "first.txt"), "first");
    const pid = await startWatcher(more);
    expect(await until(() => onDosya("first.txt") && watchLog().includes("Press Ctrl+C"))).toBe(true);
    return pid;
}

describe("logging out", () => {
    it("ends the background sync that runs on the stored key", async () => {
        addPair();
        const pid = await watching();
        const r = await dosya(["auth", "logout"]);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain(`Stopped the background sync (pid ${pid})`);
        expect(alive(pid)).toBe(false);
        writeFileSync(join(root, "private.txt"), "after the logout");
        await Bun.sleep(2500);
        expect(onDosya("private.txt")).toBe(false);
        expect(existsSync(join(syncDir, "watch.pid"))).toBe(false);
    });

    it("names one that was started with a key of its own, which goes on", async () => {
        addPair();
        const pid = await watching({ DOSYA_API_KEY: "dos_own" });
        const r = await dosya(["auth", "logout"]);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain(`(pid ${pid}) goes on`);
        writeFileSync(join(root, "more.txt"), "more");
        expect(await until(() => onDosya("more.txt"))).toBe(true);
        expect(alive(pid)).toBe(true);
    });

    it("also ends a watch in another terminal, with the exit code for not signed in", async () => {
        addPair();
        writeFileSync(join(root, "first.txt"), "first");
        const running = dosya(["sync", "watch"]);
        expect(await until(() => onDosya("first.txt"))).toBe(true);
        await dosya(["auth", "logout"]);
        writeFileSync(join(root, "private.txt"), "after the logout");
        const ended = await Promise.race([running, Bun.sleep(15_000)]);
        expect(ended).toMatchObject({ exitCode: 3 });
        expect(onDosya("private.txt")).toBe(false);
    });
});

it("uninstalling ends the background sync", async () => {
    addPair();
    const pid = await watching();
    const r = await dosya(["uninstall", "--force"]);
    expect(r.stdout).toContain(`Stopped the background sync (pid ${pid})`);
    expect(alive(pid)).toBe(false);
    await Bun.sleep(300);
    expect(existsSync(join(syncDir, "watch.log"))).toBe(false);
});

describe("removing a pair", () => {
    it("ends its uploads and its deletions, and leaves the other pairs alone", async () => {
        const id = addPair();
        const other = join(base, "other");
        mkdirSync(other);
        addPair("two-way", other);
        const pid = await watching();
        expect(existsSync(recordOf(id))).toBe(true);
        const r = await dosya(["sync", "remove", id, "--force"]);
        expect(r.stdout).toContain(`(pid ${pid}) stops syncing it`);
        rmSync(join(root, "first.txt"));
        writeFileSync(join(root, "second.txt"), "second");
        writeFileSync(join(other, "other.txt"), "other");
        expect(await until(() => onDosya("other.txt"))).toBe(true);
        await Bun.sleep(2500);
        expect(onDosya("first.txt")).toBe(true);
        expect(onDosya("second.txt")).toBe(false);
        expect(existsSync(recordOf(id))).toBe(false);
        expect(watchLog()).toContain(`[${id}] This pair was removed`);
    });

    it("stops a run that is under way, which leaves no record", async () => {
        const id = addPair();
        const names = Array.from({ length: 12 }, (_, i) => `gone ${i}.txt`);
        for (const n of names) writeFileSync(join(root, n), n);
        for (let i = 0; i < 40; i++) writeFileSync(join(root, `stays ${i}.txt`), `${i}`);
        await startWatcher();
        const all = () => api.files.size >= 52 && watchLog().includes("Press Ctrl+C");
        expect(await until(all)).toBe(true);
        let deletions = 0;
        before = async (_path, method) => { if (method === "DELETE") { deletions++; await Bun.sleep(700); } };
        for (const n of names) rmSync(join(root, n));
        expect(await until(() => deletions > 0)).toBe(true);
        await dosya(["sync", "remove", id, "--force"]);
        await Bun.sleep(3000);
        const then = deletions;
        await Bun.sleep(2500);
        expect(deletions).toBe(then);
        expect(names.filter(onDosya).length).toBeGreaterThan(0);
        expect(existsSync(recordOf(id))).toBe(false);
    });

    it("keeps a pair that was added while the question was open", async () => {
        const id = addPair();
        const late = { ...pairs()[0], id: "fedcba987654", local: join(base, "late") };
        // Answers yes like a person at a terminal, but adds a pair first.
        writeFileSync(join(base, "run", "bunfig.toml"), 'preload = ["./first.ts"]\n');
        writeFileSync(join(base, "run", "first.ts"), `
            Object.defineProperty(process.stdin, "isTTY", { value: true });
            const write = process.stdout.write.bind(process.stdout);
            process.stdout.write = (text, ...rest) => {
                if (String(text).includes("[y/N]")) require("fs").writeFileSync(${JSON.stringify(listFile())}, ${JSON.stringify(JSON.stringify({ pairs: [...pairs(), late] }))});
                return write(text, ...rest);
            };`);
        const r = await runCli(["sync", "remove", id], env(), { cwd: join(base, "run"), stdin: "y\n" });
        expect(r.stdout).toContain(`Removed ${id}`);
        expect(pairs().map(p => p.id)).toEqual(["fedcba987654"]);
    });
});

describe("adding a removed pair again", () => {
    it("goes on in the new mode", async () => {
        const id = addPair();
        const pid = await watching();
        await dosya(["sync", "remove", id, "--force"]);
        addPair("push-safe");
        rmSync(join(root, "first.txt"));
        writeFileSync(join(root, "second.txt"), "second");
        expect(await until(() => onDosya("second.txt"))).toBe(true);
        await Bun.sleep(1500);
        expect(onDosya("first.txt")).toBe(true);
        expect(alive(pid)).toBe(true);
        expect(watchLog()).toContain(`[${id}] This pair was added again (push-safe)`);
    });

    it("does not go by a record that was left over", async () => {
        const id = addPair();
        writeFileSync(join(root, "first.txt"), "first");
        expect((await dosya(["sync", "run"])).exitCode).toBe(0);
        const record = readFileSync(recordOf(id), "utf8");
        await dosya(["sync", "remove", id, "--force"]);
        writeFileSync(recordOf(id), record); // a watch that still ran wrote it once more
        rmSync(join(root, "first.txt"));
        before = path => path === "/api/workspaces" ? Response.json({ ok: true, workspaces: [{ id: WS, name: "Ends" }] }) : undefined;
        const added = await dosya(["sync", "add", root, `${WS}:/`]);
        expect(added.stderr).not.toContain("Error");
        expect(pairs().map(p => p.id)).toEqual([id]);
        await dosya(["sync", "run"]);
        expect(onDosya("first.txt")).toBe(true);
        expect(existsSync(join(root, "first.txt"))).toBe(true);
    });
});

it("a list or a key file that cannot be read for a moment ends nothing", async () => {
    const id = addPair();
    const pid = await watching();
    const [list, key] = [listFile(), join(dir, "config.json")].map(f => [f, readFileSync(f, "utf8")]);
    for (const [file, text] of [list, key]) writeFileSync(file, text.slice(0, 20));
    writeFileSync(join(root, "second.txt"), "second");
    expect(await until(() => onDosya("second.txt"))).toBe(true);
    for (const [file, text] of [list, key]) writeFileSync(file, text);
    writeFileSync(join(root, "third.txt"), "third");
    expect(await until(() => onDosya("third.txt"))).toBe(true);
    expect(alive(pid)).toBe(true);
    expect(watchLog()).not.toContain(`[${id}] This pair was`);
});

describe("which process the background sync is", () => {
    it("is settled when several starts come in the same moment", async () => {
        addPair();
        const answers = await Promise.all([1, 2, 3, 4].map(() => dosya(["sync", "watch", "--daemon"])));
        const started = answers.flatMap(r => /Watching in the background \(pid (\d+)\)/.exec(r.stdout)?.[1] ?? []).map(Number);
        for (const pid of started) pids.add(pid);
        expect(started.length).toBe(1);
        expect(answers.filter(r => r.exitCode === 2 && r.stderr.includes("already running")).length).toBe(3);
        expect((await dosya(["sync", "stop"])).stdout).toContain(`pid ${started[0]}`);
        expect(alive(started[0])).toBe(false);
        expect(readdirSync(syncDir).filter(n => n.startsWith("watch."))).toEqual(["watch.log"]);
    });

    it.skipIf(process.platform === "win32")("is found, or said to be unknown, without a ps command", async () => {
        addPair();
        const pid = await watching();
        const without = { PATH: join(base, "nothing here") };
        if (process.platform === "linux") {
            expect((await dosya(["sync", "watch", "--daemon"], without)).stderr).toContain("already running");
            expect((await dosya(["sync", "stop"], without)).stdout).toContain(`pid ${pid}`);
            expect(alive(pid)).toBe(false);
            return;
        }
        for (const args of [["sync", "stop"], ["sync", "watch", "--daemon"]]) {
            const r = await dosya(args, without);
            expect(r.exitCode).toBe(1);
            expect(r.stderr).toContain(`process ${pid}`);
            expect(alive(pid)).toBe(true);
            expect(existsSync(join(syncDir, "watch.pid"))).toBe(true);
        }
        expect((await dosya(["sync", "stop"])).stdout).toContain(`pid ${pid}`);
        expect(alive(pid)).toBe(false);
    });
});
