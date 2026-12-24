/**
 * Protected files (a vault's plugins, `.vscode`, `.env`) that change on two
 * computers. The server's version is not written here, so the two sides can
 * stay different for a long time. In that time no version may be lost: a later
 * edit goes up, an older one or a file that was never in sync here does not
 * replace what is on the server, and the person is told once.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import { pairId, saveSyncConfig } from "../../src/sync/config";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { cycleStatus, exitCodeForStatuses } from "../../src/sync/outcome";
import { describeSkippedSensitive } from "../../src/sync/sensitive-sync";
import { loadState, saveState } from "../../src/sync/state";
import type { ConflictStrategy, SyncPair } from "../../src/sync/types";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";

const DATA = ".obsidian/plugins/tasks/data.json";
const MAIN = ".obsidian/plugins/tasks/main.js";
const LIST = ".obsidian/community-plugins.json";
const STRATEGIES: ConflictStrategy[] = ["last-write-wins", "keep-both"];

let api: FakeSyncApi;
let base: string;
let client: DosyaClient;
const savedXdg = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-edits-")));
    api = startFakeSyncApi({ hashes: true });
    api.install();
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(base, { recursive: true, force: true });
});

/** One computer: its own folder, its own settings and its own sync state. */
class Computer {
    readonly root: string;
    readonly pair: SyncPair;
    constructor(readonly name: string, extra: Partial<SyncPair> = {}) {
        this.root = join(base, name, "Vault");
        mkdirSync(this.root, { recursive: true });
        this.pair = {
            id: "p_edits", local: this.root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
            syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0, ...extra,
        };
    }
    async sync(over: Partial<SyncPair> = {}): Promise<CycleResult> {
        process.env.XDG_CONFIG_HOME = join(base, this.name, "cfg");
        return runCycle(client, { ...this.pair, ...over }, false);
    }
    state() {
        process.env.XDG_CONFIG_HOME = join(base, this.name, "cfg");
        return loadState(this.pair.id);
    }
    /** Write a file; `when` is its time of change, in seconds from now. */
    write(rel: string, body: string, when = 0) {
        const path = join(this.root, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body);
        const at = Date.now() / 1000 + when;
        utimesSync(path, at, at);
    }
    remove(rel: string) { rmSync(join(this.root, rel), { recursive: true }); }
    read(rel: string) { return existsSync(join(this.root, rel)) ? readFileSync(join(this.root, rel), "utf8") : null; }
    files() {
        return readdirSync(this.root, { recursive: true, withFileTypes: true })
            .filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(this.root.length + 1).replaceAll("\\", "/")).sort();
    }
}

const serverFile = (rel: string) => api.files.get(api.paths().get(rel)!)!;
const onServer = (rel: string) => new TextDecoder().decode(api.objects.get(api.paths().get(rel)!)!);
/** When the server's version was uploaded, in seconds from now. */
const uploadedAt = (rel: string, when: number) => { serverFile(rel).updated_at = Math.floor(Date.now() / 1000) + when; };
const exitCode = (res: CycleResult) => exitCodeForStatuses([cycleStatus(res)]);

const VAULT = { "note.md": "a note", [LIST]: '["tasks"]', [MAIN]: "code v1", [DATA]: "settings v1" };

/** A computer whose vault, with a plugin, is in sync with the server. All of it was changed and uploaded an hour ago. */
async function inSync(name: string, extra: Partial<SyncPair> = {}): Promise<Computer> {
    const pc = new Computer(name, extra);
    for (const [rel, body] of Object.entries(VAULT)) pc.write(rel, body, -3600);
    expect((await pc.sync()).failures).toEqual([]);
    for (const rel of Object.keys(VAULT)) uploadedAt(rel, -3600);
    expect((await pc.sync()).failures).toEqual([]);
    return pc;
}

/** Another computer changed the plugin's settings, `when` seconds from now. */
function changedElsewhere(body: string, when: number) {
    api.updateRemoteFile(serverFile(DATA).id, body);
    uploadedAt(DATA, when);
}

for (const conflictStrategy of STRATEGIES) {
    describe(`edits on both sides (${conflictStrategy})`, () => {
        it("a refused server version, then a later edit here: the server gets the edit", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("settings from the laptop", -600);
            const refused = await pc.sync();
            expect(refused.failures.map(f => f.path)).toEqual([DATA]);
            expect(pc.read(DATA)).toBe("settings v1");
            const version = serverFile(DATA).current_version;

            pc.write(DATA, "my later settings", -60);
            const res = await pc.sync();

            expect(res.failures).toEqual([]);
            expect(exitCode(res)).toBe(EXIT.OK);
            expect(onServer(DATA)).toBe("my later settings");
            // A new version of the same file, so the laptop's stays in its history.
            expect(serverFile(DATA).current_version).toBe(version + 1);
            uploadedAt(DATA, 0);
            expect(pc.files()).toEqual(Object.keys(VAULT).sort());
        });

        it.each([
            ["after the server's version was refused", true],
            ["before the next run", false],
        ])("saved again here without a change, %s: nothing goes up", async (_when, refusedFirst) => {
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("settings from the laptop", -600);
            if (refusedFirst) await pc.sync();
            const version = serverFile(DATA).current_version;
            // What an app does when it closes: the same settings, a new time.
            pc.write(DATA, "settings v1", -60);

            const res = await pc.sync();

            expect(res.failures.map(f => [f.action, f.path])).toEqual(refusedFirst ? [] : [[`download ${DATA}`, DATA]]);
            for (let i = 0; i < 3; i++) {
                const again = await pc.sync();
                expect([again.plan, again.failures, exitCode(again)]).toEqual([[], [], EXIT.OK]);
                expect(again.skippedSensitive.map(s => [s.path, s.uploadHeld])).toEqual([[DATA, undefined]]);
            }
            expect(onServer(DATA)).toBe("settings from the laptop");
            expect(serverFile(DATA).current_version).toBe(version);
            expect(pc.files()).toEqual(Object.keys(VAULT).sort());

            pc.write(DATA, "my later settings", -5);
            expect((await pc.sync()).failures).toEqual([]);
            expect(onServer(DATA)).toBe("my later settings");
        });

        it("an older edit that is only saved again stays an older edit", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            pc.write(DATA, "my earlier settings", -900);
            changedElsewhere("settings from the laptop", -600);
            await pc.sync();
            pc.write(DATA, "my earlier settings", -60);

            for (let i = 0; i < 2; i++) {
                const res = await pc.sync();
                expect(res.plan).toEqual([]);
                expect(res.skippedSensitive.map(s => s.path)).toEqual([DATA]);
            }
            expect(onServer(DATA)).toBe("settings from the laptop");
            pc.write(DATA, "my newest settings", -5);
            await pc.sync();
            expect(onServer(DATA)).toBe("my newest settings");
        });

        it("nobody can say whether it was edited: it is held, and the next real edit goes up", async () => {
            // A server that never gave a checksum for the version both sides had.
            api.stop();
            api = startFakeSyncApi();
            api.install();
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("settings from the laptop", -600);
            pc.write(DATA, "settings v1", -60);

            const res = await pc.sync();
            expect(res.failures.map(f => [f.path, f.pending])).toEqual([[DATA, true]]);
            for (let i = 0; i < 2; i++) {
                const again = await pc.sync();
                expect([again.plan, again.failures]).toEqual([[], []]);
                expect(again.skippedSensitive.map(s => [s.path, s.uploadHeld])).toEqual([[DATA, true]]);
            }
            expect(onServer(DATA)).toBe("settings from the laptop");

            pc.write(DATA, "settings v7", -5); // the same length
            expect((await pc.sync()).failures).toEqual([]);
            expect(onServer(DATA)).toBe("settings v7");
        });

        it("without checksums from the server the file here says what both sides had", async () => {
            api.stop();
            api = startFakeSyncApi();
            api.install();
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("settings from the laptop", -600);
            await pc.sync();
            pc.write(DATA, "settings v1", -60);

            const res = await pc.sync();

            expect([res.plan, res.failures]).toEqual([[], []]);
            expect(onServer(DATA)).toBe("settings from the laptop");
        });

        it("both changed before the next run, the edit here is the later one: it goes up in that run", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("settings from the laptop", -600);
            pc.write(DATA, "my later settings", -60);

            await pc.sync();

            expect(onServer(DATA)).toBe("my later settings");
            expect(pc.read(DATA)).toBe("my later settings");
            const again = await pc.sync();
            expect(again.plan).toEqual([]);
            expect(again.failures).toEqual([]);
        });

        it.each([
            ["an older edit here", -900],
            ["an edit in the same second", -600],
        ])("%s never replaces the server's version", async (_what, when) => {
            const pc = await inSync("mine", { conflictStrategy });
            pc.write(DATA, "my earlier settings", when);
            changedElsewhere("settings from the laptop", -600);

            const first = await pc.sync();
            expect(first.failures.map(f => f.path)).toEqual([DATA]);
            expect(exitCode(first)).not.toBe(EXIT.OK);
            for (let i = 0; i < 3; i++) {
                const res = await pc.sync();
                expect(res.failures).toEqual([]);
                expect(exitCode(res)).toBe(EXIT.OK);
                expect(res.skippedSensitive.map(s => s.path)).toEqual([DATA]);
                expect(onServer(DATA)).toBe("settings from the laptop");
                expect(pc.read(DATA)).toBe("my earlier settings");
                expect(pc.files()).toEqual(Object.keys(VAULT).sort());
            }

            // The next edit is the later one again.
            pc.write(DATA, "my newest settings", -5);
            expect((await pc.sync()).failures).toEqual([]);
            expect(onServer(DATA)).toBe("my newest settings");
        });

        it("is a failure once, however often the settings change on either side", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            changedElsewhere("laptop 1", -3000);
            expect((await pc.sync()).failures).toHaveLength(1);

            for (let i = 2; i < 6; i++) {
                changedElsewhere(`laptop ${i}`, -3000 + i * 100);
                const res = await pc.sync();
                expect(res.failures).toEqual([]);
                expect(exitCode(res)).toBe(EXIT.OK);
                expect(res.skippedSensitive.map(s => s.path)).toEqual([DATA]);

                pc.write(DATA, `mine ${i}`, -3000 + i * 100 + 50);
                expect((await pc.sync()).failures).toEqual([]);
                expect(onServer(DATA)).toBe(`mine ${i}`);
                uploadedAt(DATA, -3000 + i * 100 + 60);
                const quiet = await pc.sync();
                expect(quiet.failures).toEqual([]);
                expect(quiet.skippedSensitive).toEqual([]);
            }
        });

        it("the file was replaced on the server, as saving it on a mounted drive does: refused once, and a later edit here goes up", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            api.replaceRemoteFile(DATA, "settings from the laptop");
            uploadedAt(DATA, -600);

            const first = await pc.sync();
            expect(first.failures.map(f => f.path)).toEqual([DATA]);
            for (let i = 0; i < 2; i++) {
                const res = await pc.sync();
                expect(res.failures).toEqual([]);
                expect(res.skippedSensitive.map(s => s.path)).toEqual([DATA]);
            }
            expect(pc.read(DATA)).toBe("settings v1");
            expect(onServer(DATA)).toBe("settings from the laptop");

            pc.write(DATA, "my later settings", -60);
            expect((await pc.sync()).failures).toEqual([]);
            expect(onServer(DATA)).toBe("my later settings");
            uploadedAt(DATA, 0);
            const quiet = await pc.sync();
            expect([quiet.plan, quiet.failures, quiet.skippedSensitive]).toEqual([[], [], []]);
        });

        it("a file with a wrong size on the server was in sync here all the same: a later edit goes up", async () => {
            const pc = await inSync("mine", { conflictStrategy });
            const f = serverFile(DATA);
            f.size_bytes += 5;
            const state = pc.state();
            state.files[f.id].remoteSize = f.size_bytes;
            saveState(state);
            // Two sizes in one record are a doubt, and the checksums settle it.
            expect((await pc.sync()).failures).toEqual([]);
            expect(pc.state().files[f.id]?.sizesMayDiffer).toBe(true);

            changedElsewhere("settings from the laptop", -600);
            expect((await pc.sync()).failures.map(x => x.path)).toEqual([DATA]);
            pc.write(DATA, "my later settings", -60);
            const res = await pc.sync();

            expect(res.failures).toEqual([]);
            expect(onServer(DATA)).toBe("my later settings");
        });

        it("a plugin installed by hand on a new computer does not replace the set-up one", async () => {
            await inSync("first", { conflictStrategy });
            const pc = new Computer("new", { conflictStrategy });

            const pulled = await pc.sync();
            expect(pulled.failures.map(f => f.path).sort()).toEqual([LIST, DATA, MAIN]);
            expect(exitCode(pulled)).toBe(EXIT.PARTIAL);
            expect(pc.files()).toEqual(["note.md"]);
            expect(exitCode(await pc.sync())).toBe(EXIT.OK);

            // Installed in the app: the same code, and settings that nobody has touched yet.
            pc.write(MAIN, "code v1");
            pc.write(DATA, "DEFAULTS");
            pc.write(LIST, '["tasks"]');
            const held = await pc.sync();

            // The same bytes on both sides are simply in sync.
            expect(held.failures.map(f => [f.path, f.pending])).toEqual([[DATA, true]]);
            expect(held.failures[0].error).toContain("differs from the version on the server, which was not written here");
            expect(held.failures[0].error).toContain(`dosya sync allow-sensitive ${pc.pair.id}`);
            expect(exitCode(held)).toBe(EXIT.PARTIAL);
            expect(onServer(DATA)).toBe("settings v1");

            // Told once. The app rewrites its settings all the time, and that changes nothing.
            for (let i = 0; i < 3; i++) {
                pc.write(DATA, `DEFAULTS ${i}`, i);
                const res = await pc.sync();
                expect(res.failures).toEqual([]);
                expect(exitCode(res)).toBe(EXIT.OK);
                expect(describeSkippedSensitive(res.skippedSensitive, pc.pair.id)).toContain(`1 local file was not uploaded, different from the version on the server, which was not written here: ${DATA}`);
                expect(onServer(DATA)).toBe("settings v1");
                expect(pc.read(DATA)).toBe(`DEFAULTS ${i}`);
            }

            // The command it names: the set-up version arrives, the local one stays beside it.
            const allowed = await pc.sync({ allowSensitive: true });
            expect(allowed.failures).toEqual([]);
            expect(pc.read(DATA)).toBe("settings v1");
            expect(pc.files().filter(f => f.includes("conflicted")).map(f => pc.read(f))).toEqual(["DEFAULTS 2"]);
            expect(onServer(DATA)).toBe("settings v1");
        }, 30_000);
    });
}

describe("a file that was never in sync on this computer", () => {
    it("removing it here removes nothing on the server", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        pc.write(DATA, "DEFAULTS");
        await pc.sync();
        pc.remove(".obsidian");

        for (let i = 0; i < 2; i++) {
            const res = await pc.sync();
            expect(res.failures).toEqual([]);
            expect(res.plan).toEqual([]);
        }
        expect([...api.paths().keys()].sort()).toEqual(Object.keys(VAULT).sort());
    });

    it("is held after an update from a version that only wrote down the refusal", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        for (const rec of Object.values(pc.state().sensitiveRefusals ?? {})) {
            expect(Object.keys(rec).sort()).toEqual(["path", "reason", "refusedAt", "remoteSize", "remoteUpdatedAt", "remoteVersion"]);
        }
        pc.write(DATA, "DEFAULTS");
        expect((await pc.sync()).failures.map(f => f.path)).toEqual([DATA]);
        expect(onServer(DATA)).toBe("settings v1");
    });

    it("is held when an older version wrote it down as synced without comparing the two", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        pc.write(DATA, "DEFAULTS", -60);
        const r = serverFile(DATA);
        const state = pc.state();
        state.files[r.id] = {
            remoteId: r.id, remoteName: r.name, remoteFolderId: r.folder_id, remoteSize: r.size_bytes, remoteUpdatedAt: r.updated_at,
            remoteVersion: r.current_version, localPath: DATA, localSize: 3, localMtimeMs: 1, syncedAt: 1,
        };
        saveState(state);

        for (let i = 0; i < 2; i++) {
            const res = await pc.sync();
            expect(res.skippedSensitive.filter(s => s.uploadHeld).map(s => s.path)).toEqual([DATA]);
            expect(onServer(DATA)).toBe("settings v1");
        }
    });

    it("is still held when the server's file was replaced under the same name", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        pc.write(DATA, "DEFAULTS");
        expect((await pc.sync()).failures).toHaveLength(1);

        api.replaceRemoteFile(DATA, "settings v2");
        uploadedAt(DATA, -600);
        const res = await pc.sync();

        expect(res.failures).toEqual([]);
        expect(res.skippedSensitive.filter(s => s.uploadHeld).map(s => s.path)).toEqual([DATA]);
        expect(onServer(DATA)).toBe("settings v2");
    });

    it.each(STRATEGIES)("was here before the server's version was uploaded: both stay, and that is said once (%s)", async conflictStrategy => {
        await inSync("first");
        const pc = new Computer("second", { conflictStrategy });
        // The same vault, brought here by hand. Only the settings differ.
        for (const [rel, body] of Object.entries({ ...VAULT, [DATA]: "my own settings" })) pc.write(rel, body, -7200);

        const first = await pc.sync();
        expect(first.failures.map(f => [f.path, f.pending])).toEqual([[DATA, true]]);
        expect(first.failures[0].error).toContain("not uploaded: this file differs from the version on the server");
        expect(exitCode(first)).toBe(EXIT.PARTIAL);
        for (let i = 0; i < 2; i++) {
            const res = await pc.sync();
            expect([res.failures, exitCode(res)]).toEqual([[], EXIT.OK]);
            expect(res.skippedSensitive.map(s => [s.path, s.uploadHeld])).toEqual([[DATA, true]]);
        }
        expect(pc.read(DATA)).toBe("my own settings");
        expect(onServer(DATA)).toBe("settings v1");
    });

    it("is the later one on the very first run: last-write-wins sends it, as it does with any other file", async () => {
        await inSync("first");
        const pc = new Computer("second");
        for (const [rel, body] of Object.entries({ ...VAULT, [DATA]: "my own settings" })) pc.write(rel, body, -60);
        const version = serverFile(DATA).current_version;

        const res = await pc.sync();

        expect(res.failures).toEqual([]);
        expect(onServer(DATA)).toBe("my own settings");
        expect(serverFile(DATA).current_version).toBe(version + 1);
    });

    it.each(STRATEGIES.flatMap(s => [[s, "later", 0], [s, "earlier", -7200]] as const))("goes along when the folder around it is renamed on the server (%s, saved %s than the version there)", async (conflictStrategy, _which, when) => {
        await inSync("first");
        const pc = new Computer("new", { conflictStrategy });
        await pc.sync();
        pc.write(DATA, "DEFAULTS", when);
        await pc.sync();
        // The vault goes into a folder of its own: everything in it moves.
        const wiki = api.addRemoteFolderPath("Wiki");
        for (const f of api.files.values()) if (f.folder_id === null) f.folder_id = wiki;
        for (const f of api.folders.values()) if (f.parent_id === null && f.id !== wiki) f.parent_id = wiki;

        const res = await pc.sync();

        expect(res.failures).toEqual([]);
        expect(res.skippedSensitive.filter(s => s.uploadHeld).map(s => s.path)).toEqual([`Wiki/${DATA}`]);
        expect(pc.files()).toEqual([`Wiki/${DATA}`, "Wiki/note.md"]);
        // Nothing new on the server, and nothing replaced.
        expect([...api.paths().keys()].sort()).toEqual(Object.keys(VAULT).map(f => `Wiki/${f}`).sort());
        expect(onServer(`Wiki/${DATA}`)).toBe("settings v1");

        pc.write(`Wiki/${DATA}`, "DEFAULTS, later");
        const again = await pc.sync();
        expect(again.plan).toEqual([]);
        expect(again.failures).toEqual([]);
        expect(onServer(`Wiki/${DATA}`)).toBe("settings v1");
    });

    it("goes up as before from a pair that only pushes: this computer is the source", async () => {
        await inSync("first");
        const pc = new Computer("new", { syncMode: "push" });
        pc.write(DATA, "from the source");
        const res = await pc.sync();
        expect(res.failures).toEqual([]);
        expect(onServer(DATA)).toBe("from the source");
    });

    it("goes up from a pair that was switched to push after the server's version was refused", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        pc.write(DATA, "from the source");
        expect((await pc.sync()).skippedSensitive.filter(s => s.uploadHeld).map(s => s.path)).toEqual([DATA]);

        const res = await pc.sync({ syncMode: "push" });

        expect([res.failures, res.skippedSensitive]).toEqual([[], []]);
        expect(onServer(DATA)).toBe("from the source");
    });
});

describe("a pair that allows these files", () => {
    // Windows does not let a file be renamed while an app has it open; a folder that is read-only does the same here.
    it.skipIf(process.platform === "win32")("keeps both versions also when the first try fails", async () => {
        await inSync("first");
        const pc = new Computer("new");
        await pc.sync();
        pc.write(DATA, "DEFAULTS");
        await pc.sync();

        const folder = join(pc.root, dirname(DATA));
        chmodSync(folder, 0o555);
        try {
            expect((await pc.sync({ allowSensitive: true })).failures.map(f => f.path)).toContain(DATA);
        } finally {
            chmodSync(folder, 0o755);
        }
        expect(onServer(DATA)).toBe("settings v1");
        expect((await pc.sync({ allowSensitive: true })).failures).toEqual([]);

        expect(onServer(DATA)).toBe("settings v1");
        expect(pc.read(DATA)).toBe("settings v1");
        expect(pc.files().filter(f => f.includes("conflicted")).map(f => pc.read(f))).toEqual(["DEFAULTS"]);
        // From now on it is a file like any other.
        pc.write(DATA, "changed here");
        expect((await pc.sync({ allowSensitive: true })).plan.map(a => a.kind)).toContain("upload-update");
        expect(onServer(DATA)).toBe("changed here");
    });

    it.each(STRATEGIES)("syncs them like any other file (%s)", async conflictStrategy => {
        const pc = await inSync("mine", { conflictStrategy, allowSensitive: true });
        changedElsewhere("settings from the laptop", -600);
        expect((await pc.sync()).plan.map(a => a.kind)).toEqual(["download-update"]);
        expect(pc.read(DATA)).toBe("settings from the laptop");

        pc.write(DATA, "my earlier settings", -900);
        changedElsewhere("newer settings from the laptop", -300);
        const res = await pc.sync();
        expect(res.plan.map(a => a.kind)).toEqual([conflictStrategy === "keep-both" ? "conflict" : "download-update"]);
        expect(res.skippedSensitive).toEqual([]);
        expect(pc.read(DATA)).toBe("newer settings from the laptop");
    });
});

describe("the commands", () => {
    it("a scheduled `sync run` fails once per path and names what is held back; `sync status` lists it until it is resolved", async () => {
        await inSync("first");
        const pc = new Computer("new");
        const pair = { ...pc.pair, id: pairId(pc.root, "ws_test") };
        const cfg = join(base, "new", "cfg");
        process.env.XDG_CONFIG_HOME = cfg;
        saveSyncConfig({ pairs: [pair] });
        const server = serveFakeSyncApi(api);
        const cli = async (...args: string[]) => {
            const res = await runCli(["sync", ...args], { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test" });
            return { ...res, json: args.includes("--json") ? JSON.parse(res.stdout) : undefined };
        };
        try {
            expect((await cli("run")).exitCode).toBe(EXIT.PARTIAL);
            expect((await cli("run")).exitCode).toBe(EXIT.OK);

            pc.write(DATA, "DEFAULTS");
            const held = await cli("run");
            expect(held.exitCode).toBe(EXIT.PARTIAL);
            expect(held.stderr).toContain(`not synced: upload ${DATA}: not uploaded: this file differs from the version on the server`);

            const later = await cli("run", "--json");
            expect(later.exitCode).toBe(EXIT.OK);
            expect(later.json[0].failures).toEqual([]);
            expect(later.json[0].skipped_sensitive.find((s: { path: string }) => s.path === DATA)).toMatchObject({ local_change_held: true });
            expect((await cli("status", "--json")).json.pairs[0].sensitiveRefused).toEqual([LIST, DATA, MAIN]);

            expect((await cli("allow-sensitive", pair.id)).exitCode).toBe(EXIT.OK);
            expect((await cli("run")).exitCode).toBe(EXIT.OK);
            expect((await cli("status", "--json")).json.pairs[0].sensitiveRefused).toEqual([]);
            expect(pc.read(DATA)).toBe("settings v1");
            expect(onServer(DATA)).toBe("settings v1");
        } finally {
            server.stop();
        }
    }, 120_000);

    it("an older edit here that did not go up is named, with what allowing these files does to it", async () => {
        const pc = await inSync("mine");
        pc.write(DATA, "my earlier settings", -900);
        changedElsewhere("settings from the laptop", -600);
        await pc.sync();

        const res = await pc.sync();

        expect(res.skippedSensitive).toMatchObject([{ path: DATA, localEdit: true }]);
        const line = describeSkippedSensitive(res.skippedSensitive, pc.pair.id)!;
        expect(line).toContain(`Your edit here was not uploaded: ${DATA}.`);
        expect(line).toContain("the server's version replaces it once you allow these files");
        // Without an edit there is nothing to say.
        pc.write(DATA, "settings v1", -900);
        expect(describeSkippedSensitive((await pc.sync()).skippedSensitive, pc.pair.id)).not.toContain("Your edit");
    });

    it("a path whose newer local edit went up is not listed as refused any more", async () => {
        const pc = await inSync("mine");
        changedElsewhere("settings from the laptop", -600);
        await pc.sync();
        const refused = () => Object.values(pc.state().sensitiveRefusals ?? {}).filter(r => !r.settled).map(r => r.path);
        expect(refused()).toEqual([DATA]);
        pc.write(DATA, "my later settings", -60);
        await pc.sync();
        expect(refused()).toEqual([]);
    });

    it.each(["sync", "download"])("the help of `%s` names the plugins of a notes vault", async command => {
        const { stdout } = await runCli([command, "--help"]);
        expect(stdout.replace(/\s+/g, " ")).toContain("the plugins of a notes vault");
        expect(stdout.replace(/\s+/g, " ")).not.toContain("Local changes to these paths upload either way");
    }, 60_000);

    it("a file that is deleted on the server is deleted here too, and the help says so", async () => {
        const pc = await inSync("mine");
        api.files.delete(serverFile(DATA).id);
        expect((await pc.sync()).failures).toEqual([]);
        expect(pc.files()).toEqual(Object.keys(VAULT).filter(rel => rel !== DATA).sort());

        const { stdout } = await runCli(["sync", "--help"]);
        expect(stdout.replace(/\s+/g, " ")).toContain("are deleted here when they are deleted on the server");
    }, 60_000);
});
