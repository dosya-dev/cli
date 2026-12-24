/**
 * A folder that is renamed or moved on the server takes the protected files in
 * it along on every computer: a vault with its plugins, a project with its
 * `.vscode` and `.env`. The bytes are here already and stay the kind of file
 * they were, so nothing new arrives.
 *
 * Refusing those moves split the folder in two, and the half that stayed
 * behind looked like a left-over to clean up.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { pairId, saveSyncConfig } from "../../src/sync/config";
import { runCycle } from "../../src/sync/engine";
import { cycleStatus } from "../../src/sync/outcome";
import { sensitiveMoveReason } from "../../src/sync/sensitive-sync";
import { loadState, saveState } from "../../src/sync/state";
import type { SyncPair } from "../../src/sync/types";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";

let api: FakeSyncApi;
let base: string;
let root: string;
let client: DosyaClient;
const savedXdg = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-moves-")));
    root = join(base, "Synced");
    mkdirSync(root);
    process.env.XDG_CONFIG_HOME = join(base, "cfg");
    api = startFakeSyncApi();
    api.install();
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(base, { recursive: true, force: true });
});

const pairFor = (extra: Partial<SyncPair> = {}): SyncPair => ({
    id: "p_moves", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
    syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0, ...extra,
});
function write(rel: string, body: string) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
}
const here = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null);
const serverId = (rel: string) => api.paths().get(rel)!;
const there = (rel: string) => new TextDecoder().decode(api.objects.get(serverId(rel))!);
const localFiles = () => readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(root.length + 1).replaceAll("\\", "/")).sort();
const serverFiles = () => [...api.paths().keys()].sort();

/** Rename or move a folder on the server. Only the folder's own row changes there, never its files. */
function moveServerFolder(from: string, to: string) {
    const folder = api.folders.get(api.addRemoteFolderPath(from))!;
    const slash = to.lastIndexOf("/");
    folder.parent_id = slash === -1 ? null : api.addRemoteFolderPath(to.slice(0, slash));
    folder.name = to.slice(slash + 1);
}

/** Write `files` here and sync them, so both sides hold the same. */
async function synced(files: Record<string, string>, pair = pairFor()): Promise<SyncPair> {
    for (const [rel, body] of Object.entries(files)) write(rel, body);
    expect((await runCycle(client, pair, false)).failures).toEqual([]);
    expect((await runCycle(client, pair, false)).plan).toEqual([]);
    return pair;
}

/** The next run and the one after it: clean, everything in place, nothing left to do. */
async function expectSettled(pair: SyncPair, files: string[]) {
    const res = await runCycle(client, pair, false);
    expect(res.failures).toEqual([]);
    expect(res.skippedSensitive).toEqual([]);
    expect(cycleStatus(res)).toBe("ok");
    expect(localFiles()).toEqual(files);
    expect(serverFiles()).toEqual(files);
    expect((await runCycle(client, pair, false)).plan).toEqual([]);
}

const PLUGINS = ["calendar", "dataview", "tasks"];
/** 40 notes, the vault's settings and three plugins, below `folder`. */
function vault(folder: string): Record<string, string> {
    const files: Record<string, string> = {
        [`${folder}/.obsidian/app.json`]: "{}",
        [`${folder}/.obsidian/community-plugins.json`]: JSON.stringify(PLUGINS),
    };
    for (let i = 1; i <= 40; i++) files[`${folder}/note ${i}.md`] = `note ${i}`;
    for (const p of PLUGINS) {
        for (const f of ["main.js", "manifest.json", "data.json"]) files[`${folder}/.obsidian/plugins/${p}/${f}`] = `${p} ${f}`;
    }
    return files;
}

describe("a folder renamed or moved on the server", () => {
    it.each([
        ["renamed", "Notes", "Notes", "Wiki", "Wiki"],
        ["moved into another folder", "Notes", "Notes", "Archive/2026/Notes", "Archive/2026/Notes"],
        ["moved up", "Work/Notes", "Work/Notes", "Notes", "Notes"],
        ["in a parent folder that is renamed", "Home/Notes", "Home", "House", "House/Notes"],
    ])("a vault %s keeps its plugins", async (_how, folder, from, to, after) => {
        const pair = await synced(vault(folder));
        moveServerFolder(from, to);

        await expectSettled(pair, Object.keys(vault(after)).sort());
        for (const [rel, body] of Object.entries(vault(after))) expect(here(rel), rel).toBe(body);
    }, 60_000);

    it.each([
        ["a/.env", "b/.env"],
        ["old/.vscode/settings.json", "new/.vscode/settings.json"],
        ["old/.github/workflows/ci.yml", "new/deep/.github/workflows/ci.yml"],
        ["old/conftest.py", "tests/conftest.py"],
        ["old/.config/nvim/.env", "new/.config/nvim/.env"],
        ["old/PowerShell/Modules/x/x.psm1", "new/PowerShell/Modules/x/x.psm1"],
        // Only shaped like a short name: an ordinary file.
        ["old/report~1.pdf", "new/report~1.pdf"],
    ])("%s goes to %s", async (from, to) => {
        const pair = await synced({ [from]: "mine", "readme.md": "text" });
        api.moveRemoteFile(serverId(from), to);

        await expectSettled(pair, ["readme.md", to].sort());
        expect(here(to)).toBe("mine");
    }, 30_000);

    it("a move that an earlier version refused is made up for", async () => {
        const pair = await synced(vault("Notes"));
        moveServerFolder("Notes", "Wiki");
        // What that version left behind: the notes moved, the plugins stayed, each with a recorded refusal.
        const state = loadState(pair.id);
        state.sensitiveRefusals = {};
        for (const rec of Object.values(state.files)) {
            const f = api.files.get(rec.remoteId)!;
            const to = rec.localPath.replace("Notes/", "Wiki/");
            if (!/plugins/.test(to)) {
                write(to, here(rec.localPath)!);
                rmSync(join(root, rec.localPath));
                const st = statSync(join(root, to));
                Object.assign(rec, { localPath: to, localMtimeMs: st.mtimeMs });
                continue;
            }
            state.sensitiveRefusals[rec.remoteId] = {
                path: to, reason: "it is inside a folder that is loaded automatically (.obsidian/plugins)",
                remoteUpdatedAt: f.updated_at, remoteSize: f.size_bytes, remoteVersion: f.current_version, refusedAt: 1,
            };
        }
        saveState(state);

        await expectSettled(pair, Object.keys(vault("Wiki")).sort());
        // Nothing is listed as refused any more (dosya sync status).
        expect(Object.values(loadState(pair.id).sensitiveRefusals ?? {}).filter(r => !r.settled)).toEqual([]);
    }, 60_000);

    it("a dry run plans the same moves", async () => {
        const pair = await synced(vault("Notes"));
        moveServerFolder("Notes", "Wiki");
        const res = await runCycle(client, pair, true);
        expect(res.skippedSensitive).toEqual([]);
        expect(res.plan.map(a => (a.kind === "move-local" ? a.toPath : a.kind)).sort()).toEqual(Object.keys(vault("Wiki")).sort());
    }, 60_000);

    it("a local edit goes up and the file moves", async () => {
        const pair = await synced(vault("Notes"));
        moveServerFolder("Notes", "Wiki");
        write("Notes/.obsidian/plugins/tasks/data.json", "changed here");

        await expectSettled(pair, Object.keys(vault("Wiki")).sort());
        expect(here("Wiki/.obsidian/plugins/tasks/data.json")).toBe("changed here");
        expect(there("Wiki/.obsidian/plugins/tasks/data.json")).toBe("changed here");
    }, 60_000);
});

describe("a rename that came with a newer version", () => {
    const DATA = ".obsidian/plugins/tasks/data.json";

    it("the file moves, only the new content is refused, and that once", async () => {
        const pair = await synced(vault("Notes"));
        const id = serverId(`Notes/${DATA}`);
        moveServerFolder("Notes", "Wiki");
        api.updateRemoteFile(id, "changed by somebody else");

        const res = await runCycle(client, pair, false);

        expect(localFiles()).toEqual(Object.keys(vault("Wiki")).sort());
        expect(here(`Wiki/${DATA}`)).toBe("tasks data.json");
        expect(res.failures.map(f => f.path)).toEqual([`Wiki/${DATA}`]);
        expect(res.failures[0].error).toContain(`dosya sync allow-sensitive ${pair.id}`);

        for (let i = 0; i < 3; i++) {
            const again = await runCycle(client, pair, false);
            expect(again.failures).toEqual([]);
            expect(again.skippedSensitive.map(s => s.path)).toEqual([`Wiki/${DATA}`]);
            expect(here(`Wiki/${DATA}`)).toBe("tasks data.json");
        }

        // The two sides are still known to differ: a later edit here goes up.
        write(`Wiki/${DATA}`, "changed here, later");
        api.files.get(id)!.updated_at = 5;
        expect((await runCycle(client, pair, false)).failures).toEqual([]);
        expect(there(`Wiki/${DATA}`)).toBe("changed here, later");
        await expectSettled(pair, Object.keys(vault("Wiki")).sort());
    }, 60_000);

    it.each(["last-write-wins", "keep-both"] as const)("with an older edit here (%s): the file moves, and neither version is lost", async conflictStrategy => {
        const pair = await synced(vault("Notes"), pairFor({ conflictStrategy }));
        const id = serverId(`Notes/${DATA}`);
        moveServerFolder("Notes", "Wiki");
        write(`Notes/${DATA}`, "an edit from this morning");
        api.updateRemoteFile(id, "changed by somebody else, later");
        api.files.get(id)!.updated_at = Math.floor(Date.now() / 1000) + 3600;

        for (let i = 0; i < 3; i++) {
            await runCycle(client, pair, false);
            expect(localFiles()).toEqual(Object.keys(vault("Wiki")).sort());
            expect(here(`Wiki/${DATA}`)).toBe("an edit from this morning");
            expect(there(`Wiki/${DATA}`)).toBe("changed by somebody else, later");
        }
        expect(cycleStatus(await runCycle(client, pair, false))).toBe("ok");
    }, 60_000);

    it("with a newer edit here (keep-both): the file moves and the edit goes up", async () => {
        const pair = await synced(vault("Notes"), pairFor({ conflictStrategy: "keep-both" }));
        const id = serverId(`Notes/${DATA}`);
        moveServerFolder("Notes", "Wiki");
        api.updateRemoteFile(id, "changed by somebody else");
        write(`Notes/${DATA}`, "changed here, later");

        // The server's version is refused and reported once; the edit follows.
        await runCycle(client, pair, false);
        await runCycle(client, pair, false);
        await expectSettled(pair, Object.keys(vault("Wiki")).sort());
        expect(here(`Wiki/${DATA}`)).toBe("changed here, later");
        expect(there(`Wiki/${DATA}`)).toBe("changed here, later");
    }, 60_000);
});

describe("a folder renamed on another computer", () => {
    // Sync knows no renames made on a computer: the files arrive there under
    // new ids, and then the old ones are deleted.
    const others = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Work/${i}.txt`, `work ${i}`]));
    const PLUGIN = ".obsidian/plugins/tasks/main.js";
    const DATA = ".obsidian/plugins/tasks/data.json";

    beforeEach(() => {
        api.stop();
        api = startFakeSyncApi({ hashes: true });
        api.install();
    });
    function uploadedAs(folder: string, changes: Record<string, string> = {}) {
        for (const [rel, body] of Object.entries({ ...vault(folder), ...changes })) api.addRemoteFile(rel, body);
    }
    function deletedThere(folder: string) {
        for (const [rel, id] of api.paths()) if (rel.startsWith(`${folder}/`)) api.files.delete(id);
    }

    it("keeps its plugins, and an edit made right after goes up", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki");
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect(res.failures).toEqual([]);
        expect(res.skippedSensitive).toEqual([]);
        expect(cycleStatus(res)).toBe("ok");
        expect(localFiles()).toEqual(serverFiles());
        for (const [rel, body] of Object.entries(vault("Wiki"))) expect(here(rel), rel).toBe(body);
        write(`Wiki/${DATA}`, "changed here");
        await expectSettled(pair, serverFiles());
        expect(there(`Wiki/${DATA}`)).toBe("changed here");
    }, 60_000);

    it("also when this computer sees the new files first and the deletion later", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki");
        const early = await runCycle(client, pair, false);
        expect(early.failures).toHaveLength(10);
        expect(here(`Notes/${PLUGIN}`)).toBe("tasks main.js");

        deletedThere("Notes");

        await expectSettled(pair, [...Object.keys(others), ...Object.keys(vault("Wiki"))].sort());
        for (const [rel, body] of Object.entries(vault("Wiki"))) expect(here(rel), rel).toBe(body);
    }, 60_000);

    it.each([
        ["one vault", vault("Notes")],
        ["protected files", { "Notes/.env": "A=1", "Notes/.npmrc": "b=2", "Notes/.vscode/settings.json": "{}" }],
    ])("also when the pair holds nothing but %s: the new files count as part of the folder, refused or not", async (_what, files) => {
        const pair = await synced(files);
        const renamed = Object.entries(files).map(([rel, body]) => [rel.replace("Notes/", "Wiki/"), body] as const);
        for (const [rel, body] of renamed) api.addRemoteFile(rel, body);
        await runCycle(client, pair, false);
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect(res.heldBack.count).toBe(0);
        expect(res.failures).toEqual([]);
        await expectSettled(pair, renamed.map(([rel]) => rel).sort());
        for (const [rel, body] of renamed) expect(here(rel), rel).toBe(body);
    }, 60_000);

    it("two vaults with the same plugins, renamed at once: each keeps them", async () => {
        const pair = await synced({ ...vault("Notes"), ...vault("Diary") });
        uploadedAs("Wiki");
        uploadedAs("Journal");
        await runCycle(client, pair, false);
        deletedThere("Notes");
        deletedThere("Diary");

        expect((await runCycle(client, pair, false)).heldBack.count).toBe(0);

        const files = { ...vault("Wiki"), ...vault("Journal") };
        await expectSettled(pair, Object.keys(files).sort());
        for (const [rel, body] of Object.entries(files)) expect(here(rel), rel).toBe(body);
    }, 60_000);

    const settings = (folder: string) => Object.fromEntries([".env", ".npmrc", ".vscode/settings.json", ".husky/pre-commit"].map(f => [`${folder}/${f}`, f]));
    it.each([
        {
            what: "a second vault with the same plugins, while the first one is still there",
            files: vault("Notes"), refused: vault("Copy"), gone: /\.md$/, count: 47,
        },
        {
            what: "other plugins with a file of the same name and size",
            files: vault("Notes"), refused: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Notes/.obsidian/plugins/${i}/main.js`, "tasks main.js"])),
            gone: /(main\.js|\.md)$/, count: 26,
        },
        {
            what: "a folder that came back twice",
            files: { ...settings("Notes"), ...Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`${i < 12 ? "Notes" : "Work"}/${i}.txt`, `text ${i}`])) },
            refused: { ...settings("Wiki"), ...settings("Copy") }, gone: /^Notes/, count: 16,
        },
    ])("$what does not make a mass deletion look smaller", async ({ files, refused, gone, count }) => {
        const pair = await synced(files);
        for (const [rel, body] of Object.entries(refused)) api.addRemoteFile(rel, body);
        await runCycle(client, pair, false);
        const before = localFiles();
        const some = before.filter(rel => gone.test(rel)).slice(0, count);
        for (const rel of some) api.files.delete(serverId(rel));

        const res = await runCycle(client, pair, false);

        expect(res.heldBack.count).toBe(count);
        expect(localFiles()).toEqual(before);
    }, 60_000);

    it("a dry run says so", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki");
        deletedThere("Notes");

        const res = await runCycle(client, pair, true);

        expect(res.skippedSensitive).toEqual([]);
        expect(res.plan.flatMap(a => (a.kind === "move-local" ? [a.toPath] : []))).toHaveLength(10);
        expect(localFiles()).toContain(`Notes/${PLUGIN}`);
    }, 60_000);

    it("a file that is not the same moves along as it is, and only the new content is refused", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki", { [`Wiki/${DATA}`]: "changed there" });
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect(res.failures.map(f => f.path)).toEqual([`Wiki/${DATA}`]);
        expect(here(`Wiki/${PLUGIN}`)).toBe("tasks main.js");
        expect(here(`Wiki/${DATA}`)).toBe("tasks data.json");
        expect(here(`Notes/${DATA}`)).toBeNull();
        for (let i = 0; i < 2; i++) {
            const again = await runCycle(client, pair, false);
            expect([again.plan, again.failures]).toEqual([[], []]);
            expect(again.skippedSensitive.map(s => s.path)).toEqual([`Wiki/${DATA}`]);
            expect(there(`Wiki/${DATA}`)).toBe("changed there");
        }
        // It counts as in sync with the version before, so a later edit goes up.
        api.files.get(serverId(`Wiki/${DATA}`))!.updated_at = 5;
        write(`Wiki/${DATA}`, "changed here, later");
        await expectSettled(pair, serverFiles());
        expect(there(`Wiki/${DATA}`)).toBe("changed here, later");
    }, 60_000);

    it("a small vault with one changed settings file is not taken for a mass deletion", async () => {
        const pair = await synced({ "Notes/.env": "A=1", "Notes/.npmrc": "b=2", "Notes/.vscode/settings.json": "{}" });
        api.addRemoteFile("Wiki/.env", "A=1, changed");
        api.addRemoteFile("Wiki/.npmrc", "b=2");
        api.addRemoteFile("Wiki/.vscode/settings.json", "{}");
        await runCycle(client, pair, false);
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect(res.heldBack.count).toBe(0);
        expect(localFiles()).toEqual(["Wiki/.env", "Wiki/.npmrc", "Wiki/.vscode/settings.json"]);
        expect(here("Wiki/.env")).toBe("A=1");
    }, 60_000);

    it("while the server is still hashing the new files, the old ones stay", async () => {
        api.stop();
        const stillHashing = new Set<string>();
        api = startFakeSyncApi({ hashes: true, stillHashing });
        api.install();
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki");
        for (const [rel, id] of api.paths()) if (rel.startsWith("Wiki/")) stillHashing.add(id);
        deletedThere("Notes");

        for (let i = 0; i < 2; i++) {
            const res = await runCycle(client, pair, false);
            expect(res.failures).toEqual([]);
            expect(here(`Notes/${PLUGIN}`)).toBe("tasks main.js");
            expect(here(`Notes/${DATA}`)).toBe("tasks data.json");
        }
        stillHashing.clear();
        await expectSettled(pair, serverFiles());
        expect(here(`Wiki/${PLUGIN}`)).toBe("tasks main.js");
    }, 60_000);

    it("a file of the same size with other bytes is not recorded as in sync", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki", { [`Wiki/${DATA}`]: "TASKS data.json" });
        deletedThere("Notes");

        expect((await runCycle(client, pair, false)).failures.map(f => f.path)).toEqual([`Wiki/${DATA}`]);
        expect((await runCycle(client, pair, false)).skippedSensitive.map(s => s.path)).toEqual([`Wiki/${DATA}`]);
        expect(here(`Wiki/${DATA}`)).toBe("tasks data.json");
    }, 60_000);

    it("a changed file that is deleted while its folder stays is deleted here", async () => {
        const pair = await synced({ "Notes/.env": "A=1", "Notes/readme.md": "text", ...others });
        api.addRemoteFile("Wiki/.env", "something else");
        api.files.delete(serverId("Notes/.env"));

        const res = await runCycle(client, pair, false);

        expect(res.failures.map(f => f.path)).toEqual(["Wiki/.env"]);
        expect(here("Notes/.env")).toBeNull();
        expect(here("Wiki/.env")).toBeNull();
    }, 60_000);

    it("two environments with hundreds of equal files take no more than their share of time", async () => {
        const venv = (folder: string) => Object.fromEntries(Array.from({ length: 700 }, (_, i) => [`${folder}/venv/lib/python3.12/site-packages/p${i}/__init__.py`, ""]));
        const pair = await synced({ ...venv("old"), ...others });
        for (const [rel, body] of Object.entries(venv("new"))) api.addRemoteFile(rel, body);
        await runCycle(client, pair, false);
        deletedThere("old");

        await expectSettled(pair, [...Object.keys(others), ...Object.keys(venv("new"))].sort());
    }, 20_000);

    it("goes where the folder went, not into another vault with the same plugin", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Another vault");
        await runCycle(client, pair, false);
        uploadedAs("Wiki");
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect(res.failures).toEqual([]);
        for (const [rel, body] of Object.entries(vault("Wiki"))) expect(here(rel), rel).toBe(body);
        expect(here(`Another vault/${PLUGIN}`)).toBeNull();
    }, 60_000);

    it("a plugin that is removed and comes back as another one is not brought along", async () => {
        const pair = await synced({ ".obsidian/plugins/a/main.js": "code", ...others });
        api.addRemoteFile(".obsidian/plugins/b/main.js", "code");
        api.files.delete(serverId(".obsidian/plugins/a/main.js"));

        const res = await runCycle(client, pair, false);

        expect(res.failures.map(f => f.path)).toEqual([".obsidian/plugins/b/main.js"]);
        expect(localFiles()).toEqual(Object.keys(others).sort());
    }, 60_000);

    it("a move that cannot be made is tried again, and the file stays", async () => {
        const pair = await synced({ "a/.env": "A=1", ...others });
        api.addRemoteFile("b/.env", "A=1");
        api.files.delete(serverId("a/.env"));
        mkdirSync(join(root, "b", ".env"), { recursive: true });

        for (let i = 0; i < 2; i++) {
            expect((await runCycle(client, pair, false)).failures.map(f => f.path)).toEqual(["a/.env"]);
            expect(here("a/.env")).toBe("A=1");
        }
        rmSync(join(root, "b", ".env"), { recursive: true });
        await expectSettled(pair, [...Object.keys(others), "b/.env"].sort());
        expect(here("b/.env")).toBe("A=1");
    }, 60_000);

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file that cannot be read stays until somebody can tell whether it is the same", async () => {
        const pair = await synced({ ...vault("Notes"), ...others });
        uploadedAs("Wiki");
        deletedThere("Notes");
        chmodSync(join(root, `Notes/${PLUGIN}`), 0o000);

        const first = await runCycle(client, pair, false);
        const again = await runCycle(client, pair, false);

        for (const res of [first, again]) {
            expect(res.unreadable).toEqual([`Notes/${PLUGIN}`]);
            expect(cycleStatus(res)).toBe("partial");
        }
        expect(localFiles().filter(rel => rel.startsWith("Notes/"))).toEqual([`Notes/${PLUGIN}`]);
        chmodSync(join(root, `Notes/${PLUGIN}`), 0o644);
        await expectSettled(pair, serverFiles());
        expect(here(`Wiki/${PLUGIN}`)).toBe("tasks main.js");
    }, 60_000);

    it("a pair that allows these files fetches and deletes them like any other", async () => {
        const pair = await synced({ ...vault("Notes"), ...others }, pairFor({ allowSensitive: true }));
        uploadedAs("Wiki");
        deletedThere("Notes");

        const res = await runCycle(client, pair, false);

        expect([...new Set(res.plan.map(a => a.kind))].sort()).toEqual(["delete-local", "download-new"]);
        await expectSettled(pair, serverFiles());
    }, 60_000);
});

describe("a protected file that is taken out of its folder and put into another one", () => {
    const filler = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`other/${i}.md`, `${i}`]));
    const drop = (rel: string) => api.files.delete(serverId(rel));
    const VENV = "venv/lib/python3.12/site-packages";

    it.each<[string, Record<string, string>, (between: () => Promise<unknown>) => unknown, string]>([
        ["a plugin of an old vault, into the main one",
            { "Old/.obsidian/plugins/x/main.js": "OLD", "Main/.obsidian/plugins/y/main.js": "y", "Main/a.md": "a" },
            () => moveServerFolder("Old/.obsidian/plugins/x", "Main/.obsidian/plugins/x"), "Main/.obsidian/plugins/x/main.js"],
        ["the list of enabled plugins of an old vault",
            { "Old/.obsidian/community-plugins.json": "OLD", "Main/.obsidian/community-plugins.json": "[]", "Main/a.md": "a" },
            async between => {
                drop("Main/.obsidian/community-plugins.json");
                await between();
                api.moveRemoteFile(serverId("Old/.obsidian/community-plugins.json"), "Main/.obsidian/community-plugins.json");
            }, "Main/.obsidian/community-plugins.json"],
        ["an older version of a plugin from a backup",
            { "Backup/.obsidian/plugins/x/main.js": "OLD", "Main/.obsidian/plugins/x/main.js": "x 2.0", "Main/a.md": "a" },
            async between => {
                drop("Main/.obsidian/plugins/x/main.js");
                await between();
                api.moveRemoteFile(serverId("Backup/.obsidian/plugins/x/main.js"), "Main/.obsidian/plugins/x/main.js");
            }, "Main/.obsidian/plugins/x/main.js"],
        ["the editor tasks of a sample", { "samples/bad/.vscode/tasks.json": "OLD", "work/main.c": "m" },
            () => moveServerFolder("samples/bad/.vscode", "work/.vscode"), "work/.vscode/tasks.json"],
        ["the same into a project whose own files are all in subfolders", { "samples/bad/.vscode/tasks.json": "OLD", "work/src/main.c": "m" },
            () => moveServerFolder("samples/bad/.vscode", "work/.vscode"), "work/.vscode/tasks.json"],
        ["one workflow", { "samples/bad/.github/workflows/x.yml": "OLD", "work/.github/workflows/ci.yml": "ci" },
            () => api.moveRemoteFile(serverId("samples/bad/.github/workflows/x.yml"), "work/.github/workflows/x.yml"), "work/.github/workflows/x.yml"],
        ["the settings of another server", { "staging/.env": "OLD", "production/.env": "PROD", "production/a": "a" },
            async between => {
                drop("production/.env");
                await between();
                api.moveRemoteFile(serverId("staging/.env"), "production/.env");
            }, "production/.env"],
        ["test data to the top of the tests", { "work/tests/data/conftest.py": "OLD", "work/tests/test_a.py": "t" },
            () => api.moveRemoteFile(serverId("work/tests/data/conftest.py"), "work/tests/conftest.py"), "work/tests/conftest.py"],
        ["into the synced folder itself", { "samples/bad/.vscode/tasks.json": "OLD", "main.c": "m" },
            () => moveServerFolder("samples/bad/.vscode", ".vscode"), ".vscode/tasks.json"],
        ["by an upload and a deletion", { "samples/bad/.vscode/tasks.json": "OLD", "work/main.c": "m" },
            () => { api.addRemoteFile("work/.vscode/tasks.json", "OLD"); drop("samples/bad/.vscode/tasks.json"); }, "work/.vscode/tasks.json"],
        ["the settings of a web server", { "old-site/.user.ini": "OLD", "public/index.php": "p" },
            () => api.moveRemoteFile(serverId("old-site/.user.ini"), "public/.user.ini"), "public/.user.ini"],
        ["a package of an unused environment", { [`old/${VENV}/x/__init__.py`]: "OLD", [`work/${VENV}/ok/__init__.py`]: "ok" },
            () => moveServerFolder(`old/${VENV}/x`, `work/${VENV}/x`), `work/${VENV}/x/__init__.py`],
    ])("%s: refused", async (_what, files, act, to) => {
        api.stop();
        api = startFakeSyncApi({ hashes: true });
        api.install();
        const pair = await synced({ ...files, ...filler });
        const failures = [];
        await act(() => runCycle(client, pair, false));

        for (let i = 0; i < 3; i++) failures.push(...(await runCycle(client, pair, false)).failures);

        expect(here(to)).not.toBe("OLD");
        expect(failures).toHaveLength(1);
        expect(failures[0].error).toContain("was not written because");
        // What was not moved is still there, and stays the server's to decide.
        expect((await runCycle(client, pair, false)).plan).toEqual([]);
        expect(serverFiles()).toContain(to);
    }, 60_000);

    it("the folder it goes to is judged by where it really is on this disk", () => {
        mkdirSync(join(root, ".config", "app"), { recursive: true });
        symlinkSync(join(root, ".config", "app"), join(root, "plain"), "junction");
        expect(sensitiveMoveReason(root, "old/.vscode/x.json", "other/.vscode/x.json")).toBeNull();
        expect(sensitiveMoveReason(root, "old/.vscode/x.json", "plain/.vscode/x.json")).not.toBeNull();
    });

    it("a folder made on this computer is not a new one for the next move", async () => {
        const pair = await synced({ "samples/bad/.vscode/tasks.json": "OLD", ...filler });
        write("work/main.c", "m");
        await runCycle(client, pair, false);
        moveServerFolder("samples/bad/.vscode", "work/.vscode");

        expect((await runCycle(client, pair, false)).failures).toHaveLength(1);
        expect(here("work/.vscode/tasks.json")).toBeNull();
    }, 60_000);

    it("the first run after an update still knows a renamed folder by the other files in it", async () => {
        const pair = await synced({ "Notes/.env": "mine", "Notes/readme.md": "text", "work/main.c": "m", "bad/.env": "OLD", "bad/x.md": "x" });
        saveState({ ...loadState(pair.id), folders: {} }); // an earlier version kept nothing about folders
        moveServerFolder("Notes", "Wiki");
        api.moveRemoteFile(serverId("bad/.env"), "work/.env");

        await runCycle(client, pair, false);

        expect(here("Wiki/.env")).toBe("mine");
        expect(here("work/.env")).toBeNull();
        expect(here("bad/.env")).toBe("OLD");
    }, 60_000);
});

describe("a rename that would bring a file to life", () => {
    it.each([
        // An ordinary file becomes a protected one.
        ["notes.txt", ".bashrc"],
        ["x/main.js", ".obsidian/plugins/x/main.js"],
        [".vscode/old/tasks.json", ".vscode/tasks.json"],
        // The same kind of place, but another plugin of the vault: that one may be switched on.
        [".obsidian/plugins/a/main.js", ".obsidian/plugins/b/main.js"],
        [".obsidian/plugins/a/old/main.js", ".obsidian/plugins/a/main.js"],
        // Deeper inside a protected folder than before.
        ["backup/.env", ".config/app/.env"],
        // Another spelling: a disk that tells the two apart reads only one of them.
        ["app/.ENV", "app/.env"],
        // A folder that only looks like a short name can open another one.
        ["old/VSCODE~1/x.json", "new/VSCODE~1/x.json"],
    ])("%s stays when it is renamed to %s", async (from, to) => {
        const pair = await synced({ [from]: "mine", "readme.md": "text" });
        const id = serverId(from);
        api.moveRemoteFile(id, to);

        const res = await runCycle(client, pair, false);

        expect(res.failures).toHaveLength(1);
        expect(res.failures[0].error).toContain("refused");
        expect(localFiles()).toEqual([from, "readme.md"].sort());
        const again = await runCycle(client, pair, false);
        expect(again.failures).toEqual([]);
        expect(again.plan).toEqual([]);
        expect(serverFiles()).toEqual([to, "readme.md"].sort());
    }, 30_000);

    it("deleting what stayed here deletes nothing on the server", async () => {
        const pair = await synced({
            ".obsidian/plugins/a/main.js": "mine", "drafts/tasks.json": "mine too",
            ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`note ${i}.md`, `${i}`])),
        });
        // Only the row of the folder changes: the files in it look untouched.
        moveServerFolder(".obsidian/plugins/a", ".obsidian/plugins/b");
        moveServerFolder("drafts", ".vscode");
        const after = serverFiles();
        expect((await runCycle(client, pair, false)).failures).toHaveLength(2);

        rmSync(join(root, ".obsidian"), { recursive: true });
        rmSync(join(root, "drafts"), { recursive: true });

        for (let i = 0; i < 3; i++) {
            expect((await runCycle(client, pair, false)).plan.filter(a => a.kind === "delete-remote")).toEqual([]);
            expect(serverFiles()).toEqual(after);
        }
        expect(there(".vscode/tasks.json")).toBe("mine too");
    }, 60_000);

    it("a file that is there already is never replaced", async () => {
        const pair = await synced({ "Notes/.env": "from Notes", "readme.md": "text" });
        const id = serverId("Notes/.env");
        write("Wiki/.env", "somebody's own");
        api.moveRemoteFile(id, "Wiki/.env");

        for (let i = 0; i < 2; i++) {
            const res = await runCycle(client, pair, false);
            expect(res.failures).toHaveLength(1);
            expect(here("Notes/.env")).toBe("from Notes");
            expect(here("Wiki/.env")).toBe("somebody's own");
            expect(there("Wiki/.env")).toBe("from Notes");
        }
    }, 30_000);

    it("the place can begin in the synced folder itself", async () => {
        root = join(base, "site", ".github");
        const pair = await synced({ "workflows/ci.yml": "mine", "CODEOWNERS": "* @me" });
        api.moveRemoteFile(serverId("workflows/ci.yml"), "workflows/release.yml");

        expect((await runCycle(client, pair, false)).failures).toHaveLength(1);
        expect(localFiles()).toEqual(["CODEOWNERS", "workflows/ci.yml"]);
    }, 30_000);

    it("an old copy in a backup folder does not move into the home folder", async () => {
        const pair = await synced(
            { "backup/.bashrc": "old", "backup/.ssh/authorized_keys": "old key", "code/a/.env": "A=1" },
            pairFor({ id: pairId(root, "ws_test") }),
        );
        api.moveRemoteFile(serverId("backup/.bashrc"), ".bashrc");
        api.moveRemoteFile(serverId("backup/.ssh/authorized_keys"), ".ssh/authorized_keys");
        // Below the home folder a project still moves as a whole.
        moveServerFolder("code/a", "code/b");
        saveSyncConfig({ pairs: [pair] });

        // In a process of its own: that is where HOME says what the home folder is.
        const server = serveFakeSyncApi(api);
        try {
            const res = await runCli(["sync", "run", "--json"], {
                HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!,
                DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test",
                BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", // Bun keeps it in the home folder
            });
            expect(res.exitCode).toBe(6);
            expect(res.stdout).toContain("refused: .bashrc was not written");
            expect(res.stdout).toContain("refused: .ssh/authorized_keys was not written");
        } finally {
            server.stop();
        }
        expect(localFiles()).toEqual(["backup/.bashrc", "backup/.ssh/authorized_keys", "code/b/.env"]);
    }, 60_000);
});
