/**
 * `dosya sync watch --daemon` says that it is watching only when a watcher is
 * up. It is refused for the same reasons as `dosya sync watch`, in the same
 * words and with the same exit code, and a watcher that dies while starting
 * is reported with what it had to say. A share that hangs does not hold up the
 * start, and one that is interrupted leaves nothing behind.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { waitForWatcher } from "../../src/commands/sync";
import { pairId } from "../../src/sync/config";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

const WS = "ws_bg";
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
let root: string;
let syncDir: string;

beforeAll(() => { api = startFakeSyncApi(); api.install(); server = serveFakeSyncApi(api); });
afterAll(() => { server.stop(); api.stop(); });
beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-bg-")));
    root = join(base, "docs");
    syncDir = join(base, "xdg", "dosya", "sync");
    mkdirSync(root);
    mkdirSync(join(base, "run"));
    api.files.clear();
});
afterEach(async () => {
    await dosya(["sync", "stop"]);
    rmSync(base, { recursive: true, force: true });
});

const dosya = (args: string[], env: Record<string, string> = {}, unsetEnv: string[] = []) => runCli(args, {
    XDG_CONFIG_HOME: join(base, "xdg"), DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test", ...env,
}, { cwd: join(base, "run"), unsetEnv });

/** `dosya sync watch ...` as a process of its own, which is ended by force should it hang. */
const watch = (args: string[] = [], env: Record<string, string> = {}, through: string[] = []) => Bun.spawn(
    [...through, process.execPath, "run", join(import.meta.dir, "..", "..", "src", "index.ts"), "sync", "watch", ...args],
    {
        cwd: join(base, "run"), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL",
        env: { ...process.env, XDG_CONFIG_HOME: join(base, "xdg"), DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test", ...env },
    },
);
async function answer(proc: ReturnType<typeof watch>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
}
/** Put a reader behind the command that takes its time, so that the pipe between them fills up. */
const slowly = (redirect: string) => ["/bin/sh", "-c", `"$@" ${redirect} | { sleep 2; cat; }`, "sh"];

function addPair(local = root): string {
    const id = pairId(local, `${WS}:`);
    const file = join(syncDir, "config.json");
    mkdirSync(syncDir, { recursive: true });
    const pairs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).pairs : [];
    pairs.push({
        id, local, remoteWorkspaceId: WS, remoteFolderId: null, syncMode: "two-way",
        conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
    });
    writeFileSync(file, JSON.stringify({ pairs }));
    return id;
}
/** Have every process run `code` before anything else. */
function first(code: string): void {
    writeFileSync(join(base, "run", "bunfig.toml"), 'preload = ["./first.ts"]\n');
    writeFileSync(join(base, "run", "first.ts"), code);
}
/** The same for the background process, and only that one. */
const inTheBackground = (code: string, everywhere = "") =>
    first(`${everywhere}\nif (process.argv.includes("watch") && !process.argv.includes("--daemon")) { ${code} }\n`);
/** Answer for these folders as a share that hangs does: the thread that asks for one never comes back. */
function hanging(...folders: string[]): string {
    const pipe = join(base, "nobody writes here");
    spawnSync("mkfifo", [pipe]);
    return `const files = require("fs/promises"), stat = files.stat;
        files.stat = (path, ...rest) => ${JSON.stringify(folders)}.includes(String(path)) ? files.open(${JSON.stringify(pipe)}, "r") : stat(path, ...rest);`;
}
/** What a start left in the sync folder besides the list of pairs. */
const leftBehind = () => (existsSync(syncDir) ? readdirSync(syncDir) : []).filter(n => n.startsWith("watch.")).sort();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 20_000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (what()) return true;
    return what();
}

describe("sync watch --daemon is refused like sync watch", () => {
    const noPair = "0123456789ab";
    const cases: [string, string[], number, string, () => void, string[]][] = [
        ["without a key", [], 3, "Not authenticated", () => { addPair(); }, ["DOSYA_API_KEY"]],
        ["without a pair", [], 2, "No sync pairs configured", () => {}, []],
        ["for a pair that does not exist", [noPair], 2, `No such pair: ${noPair}`, () => { addPair(); }, []],
        ["with a damaged list of pairs", [], 2, "Cannot read your sync pairs", () => { addPair(); writeFileSync(join(syncDir, "config.json"), "{"); }, []],
    ];
    for (const [name, args, code, message, prepare, unset] of cases) {
        it(name, async () => {
            prepare();
            const foreground = await dosya(["sync", "watch", ...args], {}, unset);
            const background = await dosya(["sync", "watch", ...args, "--daemon"], {}, unset);
            expect(foreground.exitCode).toBe(code);
            expect(foreground.stderr).toContain(message);
            expect(background.exitCode).toBe(code);
            expect(background.stderr).toBe(foreground.stderr);
            expect(background.stdout).not.toContain("Watching");
            expect(leftBehind()).toEqual([]);
        });
    }

    it("answers with a JSON object under --json", async () => {
        const r = await dosya(["sync", "watch", "--daemon", "--json"]);
        expect(r.exitCode).toBe(2);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 2 });
    });
});

describe("sync watch --daemon", () => {
    it("starts a watcher that syncs, that a second start leaves alone, and that sync stop ends", async () => {
        const id = addPair();
        writeFileSync(join(root, "note.txt"), "hello");
        const started = await dosya(["sync", "watch", "--daemon"]);
        expect(started.exitCode).toBe(0);
        expect(started.stderr).toBe("");
        const pid = Number(/Watching in the background \(pid (\d+)\)/.exec(started.stdout)?.[1]);
        expect(alive(pid)).toBe(true);
        expect(started.stdout).toContain(join(syncDir, "watch.log"));
        expect(leftBehind()).toEqual(["watch.log", "watch.pid"]);
        expect(await until(() => [...api.files.values()].some(f => f.name === "note.txt"))).toBe(true);

        const again = await dosya(["sync", "watch", "--daemon"]);
        expect(again.exitCode).toBe(2);
        expect(again.stderr).toContain("already running");
        expect(alive(pid)).toBe(true);
        expect(JSON.parse((await dosya(["sync", "status", id, "--json"])).stdout).background).toEqual({ running: true, pid });

        const stopped = await dosya(["sync", "stop"]);
        expect(stopped.stdout).toContain(`pid ${pid}`);
        expect(await until(() => !alive(pid))).toBe(true);
    }, 120_000);

    it("does not say it is watching when the watcher dies while starting", async () => {
        addPair();
        writeFileSync(join(syncDir, "watch.log"), "a line of an earlier run\n");
        inTheBackground(`console.error("cannot start: out of file handles"); process.exit(4);`);
        const r = await dosya(["sync", "watch", "--daemon"]);
        expect(r.exitCode).toBe(4);
        expect(r.stdout).not.toContain("Watching");
        expect(r.stderr).toContain("cannot start: out of file handles");
        expect(r.stderr).not.toContain("earlier run");
        expect(r.stderr).toContain(join(syncDir, "watch.log"));
        expect(leftBehind()).toEqual(["watch.log"]);
    });

    it("fails with 1 when the watcher ends without an error code of its own", async () => {
        addPair();
        for (const code of ["process.exit(0);", "process.kill(process.pid, 'SIGKILL'); Bun.sleepSync(5000);"]) {
            inTheBackground(code);
            const r = await dosya(["sync", "watch", "--daemon"]);
            expect(r.exitCode).toBe(1);
            expect(r.stdout).not.toContain("Watching");
            expect(leftBehind()).toEqual(["watch.log"]);
        }
    });

    it("keeps watching, and says so, when a folder is missing", async () => {
        const gone = addPair(join(base, "usb disk ü"));
        addPair();
        writeFileSync(join(root, "note.txt"), "hello");
        const r = await dosya(["sync", "watch", "--daemon"]);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Watching in the background");
        expect(r.stderr).toContain(`[${gone}]`);
        expect(r.stderr).toContain("usb disk ü does not exist");
        expect(await until(() => [...api.files.values()].some(f => f.name === "note.txt"))).toBe(true);
    });

    it.skipIf(process.platform === "win32")("returns, and names the folder, when one is on a share that hangs", async () => {
        const share = join(base, "share ü");
        const hung = addPair(share);
        const fine = addPair();
        writeFileSync(join(root, "note.txt"), "hello");
        first(hanging(share));
        const r = await answer(watch(["--daemon"]));
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Watching in the background");
        expect(r.stdout).toContain("Stop it with: dosya sync stop");
        expect(r.stderr).toContain(`[${hung}] the local folder ${share} did not answer`);
        expect(r.stderr).not.toContain(fine);
        expect(await until(() => [...api.files.values()].some(f => f.name === "note.txt"))).toBe(true);
    });

    it.skipIf(process.platform === "win32")("syncs the other pairs, and hears sync stop, while one is on a share that hangs", async () => {
        const share = join(base, "share");
        addPair(share);
        addPair();
        writeFileSync(join(root, "note.txt"), "hello");
        // Whoever reads in there without asking first waits for as long as the share does.
        first(`${hanging(share)}
            for (const name of ["readFileSync", "lstatSync", "readdirSync", "accessSync"]) {
                const fs = require("fs"), real = fs[name];
                fs[name] = (path, ...rest) => { if (String(path).startsWith(${JSON.stringify(share)})) Bun.sleepSync(20_000); return real(path, ...rest); };
            }`);
        const r = await answer(watch(["--daemon"]));
        const pid = Number(/\(pid (\d+)\)/.exec(r.stdout)?.[1]);
        expect(await until(() => [...api.files.values()].some(f => f.name === "note.txt"), 8000)).toBe(true);
        process.kill(pid);
        expect(await until(() => !alive(pid), 2000)).toBe(true);
    });

    it.skipIf(process.platform === "win32")("says why the watcher ended when such shares keep every file thread busy", async () => {
        const shares = [join(base, "a"), join(base, "b")];
        for (const share of shares) addPair(share);
        inTheBackground(`console.error("cannot start: out of file handles"); process.exit(4);`, hanging(...shares));
        const r = await answer(watch(["--daemon", "--json"], { UV_THREADPOOL_SIZE: "2" }));
        expect(r.exitCode).toBe(4);
        expect(r.stderr).toContain("cannot start: out of file handles");
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 4 });
        expect(leftBehind()).toEqual(["watch.log"]);
    });

    it.skipIf(process.platform === "win32")("has said everything when it ends, also to a slow reader", async () => {
        const gone = Array.from({ length: 300 }, (_, i) => addPair(join(base, "not there", `${"x".repeat(200)}${i}`)));
        const up = await answer(watch(["--daemon"], {}, slowly("2>&1")));
        expect(up.stdout.length).toBeGreaterThan(100_000);
        expect(gone.filter(id => !up.stdout.includes(`[${id}]`))).toEqual([]);
        expect(up.stdout).toEndWith("Stop it with: dosya sync stop\n");

        await dosya(["sync", "stop"]);
        inTheBackground(`console.error("reason ".repeat(30_000)); process.exit(4);`);
        const failed = await answer(watch(["--daemon", "--json"], {}, slowly("2>/dev/null")));
        expect(failed.stdout.length).toBeGreaterThan(65_536);
        expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, exit_code: 4 });
    });

    // Loading, it has nothing yet that could answer a signal. Later on it has,
    // but waiting for a disk that does not answer it does not get to it.
    const stuck = `require("fs").writeFileSync("stuck", String(process.pid)); Bun.sleepSync(20_000);`;
    for (const [when, code, log] of [
        ["loads", stuck, null],
        ["waits for a disk", `const fs = require("fs"), read = fs.readFileSync;
            fs.readFileSync = (path, ...rest) => { if (String(path).endsWith("config.json")) { ${stuck} } return read(path, ...rest); };`, "a line of an earlier run\n"],
    ] as const) {
        it.skipIf(process.platform === "win32")(`leaves nothing behind when it is interrupted while the watcher ${when}`, async () => {
            addPair();
            const logFile = join(syncDir, "watch.log");
            if (log !== null) writeFileSync(logFile, log);
            inTheBackground(code);
            const start = watch(["--daemon"]);
            expect(await until(() => existsSync(join(base, "run", "stuck")))).toBe(true);
            await Bun.sleep(200);
            const pid = Number(readFileSync(join(base, "run", "stuck"), "utf8"));
            start.kill("SIGINT");
            const r = await answer(start);
            expect(r.exitCode).toBe(130);
            expect(r.stdout).toBe("");
            expect(await until(() => !alive(pid), 3000)).toBe(true);
            expect(leftBehind()).toEqual(log === null ? [] : ["watch.log"]);
            if (log !== null) expect(readFileSync(logFile, "utf8")).toBe(log);
        });
    }

    it("leaves no watcher that nothing knows of when it cannot note its pid", async () => {
        addPair();
        mkdirSync(join(syncDir, "watch.pid"));
        inTheBackground(`require("fs").writeFileSync("started", String(process.pid));`);
        const r = await answer(watch(["--daemon"]));
        expect(r.exitCode).toBe(1);
        expect(r.stdout).not.toContain("Watching");
        const started = join(base, "run", "started");
        const running = await until(() => existsSync(started) && readFileSync(started, "utf8") !== "", 3000) && alive(Number(readFileSync(started, "utf8")));
        if (running) process.kill(Number(readFileSync(started, "utf8")));
        expect(running).toBe(false);
    });

    it("answers for its own watcher when another start comes in between", async () => {
        if (process.platform === "win32") return; // no SIGSTOP there
        addPair();
        // The first watcher holds the command that started it still, so the
        // other start begins and ends while that one waits for its watcher.
        // Only that command: were it gone, the parent would be some other process.
        const held = join(base, "held");
        inTheBackground(`const fs = require("fs");
            if (String(process.ppid) === process.env.DOSYA_SYNC_STARTER && !fs.existsSync(${JSON.stringify(held)})) {
                fs.writeFileSync(${JSON.stringify(held)}, String(process.ppid));
                process.kill(process.ppid, "SIGSTOP");
            }`);
        server.requests.length = 0;
        const first = dosya(["sync", "watch", "--daemon"]);
        const answers: Awaited<typeof first>[] = [];
        try {
            expect(await until(() => server.requests.length > 0)).toBe(true); // its watcher syncs, so it is up
            rmSync(join(syncDir, "watch.pid"), { force: true }); // the other start looked before this was written
            answers.push(await dosya(["sync", "watch", "--daemon"]));
        } finally {
            if (existsSync(held)) process.kill(Number(readFileSync(held, "utf8")), "SIGCONT");
            answers.push(await first);
        }
        const pids = answers.map(r => Number(/\(pid (\d+)\)/.exec(r.stdout + r.stderr)?.[1]));
        const running = pids.map(pid => pid > 0 && alive(pid));
        pids.forEach((pid, i) => { if (running[i]) process.kill(pid); });

        for (const r of answers) {
            expect(r.stderr).toBe("");
            expect(r.stdout).toContain("Watching in the background");
            expect(r.exitCode).toBe(0);
        }
        expect(running).toEqual([true, true]);
        expect(pids[0]).not.toBe(pids[1]);
        expect(leftBehind()).toEqual(["watch.log", "watch.pid"]);
    });

    it("passes the key given with --key on to the watcher", async () => {
        addPair();
        const r = await dosya(["sync", "watch", "--daemon", "--key", "dos_flag"], {}, ["DOSYA_API_KEY"]);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Watching in the background");
    });
});

describe("the file in which a watcher says that it is up", () => {
    const synced = () => [...api.files.values()].some(f => f.name === "note.txt");
    beforeEach(() => { addPair(); writeFileSync(join(root, "note.txt"), "hello"); });

    it("is not written when the command that started it is no longer there", async () => {
        const starter = Bun.spawn([process.execPath, "-e", ""]);
        await starter.exited;
        const watcher = watch([], { DOSYA_SYNC_STARTER: String(starter.pid) });
        try {
            expect(await until(synced)).toBe(true);
            expect(leftBehind()).toEqual([]);
        } finally {
            watcher.kill();
            await watcher.exited;
        }
        expect(leftBehind()).toEqual([]);
    });

    it("goes with the watcher when that command did not take it", async () => {
        const watcher = watch([], { DOSYA_SYNC_STARTER: String(process.pid) });
        try {
            expect(await until(() => existsSync(join(syncDir, `watch.${process.pid}.ready`)))).toBe(true);
        } finally {
            watcher.kill();
            await watcher.exited;
        }
        expect(leftBehind()).toEqual([]);
    });

    it("goes after a minute when that command did not take it", async () => {
        // A minute that takes half a second.
        inTheBackground(`const wait = setTimeout; globalThis.setTimeout = (what, ms, ...rest) => wait(what, ms === 60_000 ? 500 : ms, ...rest);`);
        const watcher = watch([], { DOSYA_SYNC_STARTER: String(process.pid) });
        try {
            expect(await until(synced)).toBe(true); // so it has said that it is up
            expect(await until(() => leftBehind().length === 0, 5000)).toBe(true);
            expect(watcher.exitCode).toBe(null);
        } finally {
            watcher.kill();
            await watcher.exited;
        }
    });
});

describe("waitForWatcher", () => {
    const run = (code: string) => {
        const child = Bun.spawn([process.execPath, "-e", code], { stdout: "ignore", stderr: "ignore" });
        const ended = child.exited.then(code => ({ code, signal: child.signalCode }));
        return { child, ended };
    };

    it("tells up, dead and still starting apart", async () => {
        const { child, ended } = run("setTimeout(() => {}, 60000)");
        try {
            let asked = 0;
            expect(await waitForWatcher(ended, () => ++asked > 3, 30_000)).toBe("up");
            expect(await waitForWatcher(ended, () => false, 200)).toBe("starting");
        } finally {
            child.kill();
        }
        expect(await waitForWatcher(run("process.exit(5)").ended, () => false, 30_000)).toMatchObject({ code: 5 });
    });
});
