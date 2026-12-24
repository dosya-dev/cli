/**
 * The CLI keeps an API key and its sync records in a folder of its own. Synced
 * with a home folder, the key lay readable on dosya, and each run rewrote the
 * records, so the next one had something to upload again.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { walkDir } from "../../src/commands/upload";
import { pairId } from "../../src/sync/config";
import type { SyncMode } from "../../src/sync/types";

setDefaultTimeout(60_000);

const WS = "ws_own";
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
let home: string;

beforeAll(() => { api = startFakeSyncApi(); api.install(); server = serveFakeSyncApi(api); });
afterAll(() => { server.stop(); api.stop(); });
beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-own-")));
    home = join(base, "home");
    mkdirSync(home);
    mkdirSync(join(base, "run"));
    writeFileSync(join(home, "note.txt"), "hello");
    api.files.clear();
    api.folders.clear();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** Where the settings are, and the environment that puts them there. */
const PLACES: [string, () => { dir: string; env: Record<string, string> }][] = [
    ["~/.dosya", () => ({ dir: join(home, ".dosya"), env: {} })],
    ["XDG_CONFIG_HOME in the folder", () => ({ dir: join(home, "settings", "dosya"), env: { XDG_CONFIG_HOME: join(home, "settings") } })],
    ["XDG_CONFIG_HOME through a link", () => {
        mkdirSync(join(home, "real"));
        symlinkSync(join(home, "real"), join(base, "link"));
        return { dir: join(home, "real", "dosya"), env: { XDG_CONFIG_HOME: join(base, "link") } };
    }],
];
const cli = (args: string[], env: Record<string, string>) =>
    runCli(args, { HOME: home, DOSYA_API_BASE: server.url, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env }, { cwd: join(base, "run"), unsetEnv: ["DOSYA_API_KEY", ...(env.XDG_CONFIG_HOME ? [] : ["XDG_CONFIG_HOME"])] });
function configure(dir: string, syncMode: SyncMode | null = "push-safe", local = home): string {
    const id = pairId(local, `${WS}:`);
    mkdirSync(join(dir, "sync"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "dos_secret", api_base: server.url }), { mode: 0o600 });
    if (syncMode) writeFileSync(join(dir, "sync", "config.json"), JSON.stringify({ pairs: [{
        id, local, remoteWorkspaceId: WS, remoteFolderId: null, syncMode, conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 600_000,
    }] }));
    return id;
}
const onDosya = () => [...api.files.values()].map(f => f.name).sort();

describe.each(PLACES)("settings in %s", (_name, place) => {
    it("are never uploaded, and the pair comes to rest", async () => {
        const { dir, env } = place();
        configure(dir);
        const first = await cli(["sync", "run"], env);
        expect(first.stderr).not.toContain("API key");
        expect(first.exitCode).toBe(0);
        expect(onDosya()).toEqual(["note.txt"]);
        const again = JSON.parse((await cli(["sync", "run", "--json"], env)).stdout);
        expect(JSON.stringify(again)).toContain('"applied":0');
    });

    it("start no run of a watch", async () => {
        const { dir, env } = place();
        configure(dir);
        server.requests.length = 0;
        const runs = () => server.requests.filter(r => r.includes("/api/sync/snapshot")).length;
        await cli(["sync", "watch", "--daemon"], env);
        try {
            for (let i = 0; i < 100 && !onDosya().includes("note.txt"); i++) await Bun.sleep(50);
            await Bun.sleep(3500);
            const quiet = runs();
            await Bun.sleep(3000);
            expect(runs()).toBe(quiet);
            writeFileSync(join(home, "second.txt"), "2");
            for (let i = 0; i < 100 && !onDosya().includes("second.txt"); i++) await Bun.sleep(50);
            expect(onDosya()).toEqual(["note.txt", "second.txt"]);
        } finally {
            await cli(["sync", "stop"], env);
        }
    });

    it("are left out of a folder upload, which says so", () => {
        const { dir, env } = place();
        configure(dir);
        const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
        delete process.env.XDG_CONFIG_HOME;
        Object.assign(process.env, env);
        try {
            const walked = walkDir(home);
            expect(walked.files).toEqual([join(home, "note.txt")]);
            expect(walked.own).toEqual([dir]);
            expect(walkDir(dir).files.sort()).toEqual([join(dir, "config.json"), join(dir, "sync", "config.json")]); // named itself
        } finally {
            for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    });

    it("cannot be made a pair", async () => {
        const { dir, env } = place();
        configure(dir, null);
        for (const folder of [dir, join(dir, "sync")]) {
            const r = await cli(["sync", "add", folder, `${WS}:`], env);
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain("is where dosya keeps its own settings");
        }
        expect(existsSync(join(dir, "sync", "config.json"))).toBe(false);
    });
});

describe.each(["two-way", "push", "push-safe", "pull", "pull-safe"] as SyncMode[])("%s: settings an earlier version uploaded", mode => {
    it("are forgotten, deleted on neither side, and named until they are gone", async () => {
        const dir = join(home, ".dosya");
        const id = configure(dir, mode);
        api.addRemoteFile("note.txt", "hello");
        const file = api.addRemoteFile(".dosya/config.json", readFileSync(join(dir, "config.json"), "utf8"));
        // The record of the version that synced it.
        const now = (path: string) => { const s = Bun.file(path); return { size: s.size, mtime: s.lastModified }; };
        const at = now(join(dir, "config.json"));
        const f = api.files.get(file)!;
        mkdirSync(join(dir, "sync", "state"), { recursive: true });
        writeFileSync(join(dir, "sync", "state", `${id}.json`), JSON.stringify({ pairId: id, lastFullSyncAt: 1, folders: {}, files: { [file]: {
            remoteId: file, remoteName: "config.json", remoteFolderId: f.folder_id, remoteVersion: 1, remoteSize: f.size_bytes, remoteUpdatedAt: f.updated_at,
            localPath: ".dosya/config.json", localSize: at.size, localMtimeMs: at.mtime, syncedAt: 1,
        } } }));
        const text = readFileSync(join(dir, "config.json"), "utf8");
        for (let i = 0; i < 2; i++) {
            const r = await cli(["sync", "run"], {});
            expect(r.stderr).toContain("dosya holds a copy of the CLI's settings, with an API key in plain text: .dosya/config.json");
            expect(api.files.has(file)).toBe(true);
            expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(text);
        }
        expect((await cli(["sync", "run", "--json"], {})).stdout).toMatch(/"settings_on_dosya": \[\s*"\.dosya\/config\.json"\s*\]/);
        api.files.delete(file);
        const after = await cli(["sync", "run"], {});
        expect(after.stderr).not.toContain("API key");
        expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(text);
    });
});
