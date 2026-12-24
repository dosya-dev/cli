/**
 * A folder that is locked on dosya is left out of the listing, and the listing
 * names it. Its files are not deleted ones: nothing here is touched, nothing
 * is uploaded into a second folder of that name, and it goes on where it was
 * when the lock is gone.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join, sep } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { describeLockedFolders } from "../../src/sync/locked-folders";
import { cycleStatus } from "../../src/sync/outcome";
import { loadState, saveState } from "../../src/sync/state";
import { watchReport } from "../../src/sync/watch";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncMode, SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
const savedXdg = process.env.XDG_CONFIG_HOME;
const MODES: SyncMode[] = ["two-way", "push", "push-safe", "pull", "pull-safe"];

const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
};
const here = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name)).sort().map(full => [full.slice(root.length + 1).split(sep).join("/"), readFileSync(full, "utf8")]));
const onDosya = () => Object.fromEntries([...api.paths()].sort().map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
const folderId = (name: string) => [...api.folders.values()].find(f => f.name === name)!.id;
const run = (syncMode: SyncMode = "two-way", remoteFolderId: string | null = null): Promise<CycleResult> => {
    const pair: SyncPair = { id: "pr", local: root, remoteWorkspaceId: "ws_test", remoteFolderId, syncMode, conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000 };
    return runCycle(new DosyaClient(api.base, "dos_test"), pair, false);
};

const FILES = { "keep.txt": "keep", "secret/a.txt": "a", "secret/deep/b.txt": "b", "other/c.txt": "c" };
async function synced(): Promise<void> {
    for (const [rel, body] of Object.entries(FILES)) write(rel, body);
    await run();
    expect((await run()).plan).toEqual([]);
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-lck-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-lck-src-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("a folder that is locked on dosya", () => {
    for (const mode of MODES) {
        it(`${mode}: is left as it is on both sides, and goes on after the lock`, async () => {
            await synced();
            const before = onDosya();
            api.locked.add(folderId("secret"));
            for (let i = 0; i < 3; i++) {
                const res = await run(mode);
                expect(res.plan).toEqual([]);
                expect(res.failures).toEqual([]);
                expect(res.heldBack.count).toBe(0);
                expect(res.locked).toEqual({ folders: ["secret"], waiting: 0 });
                expect(cycleStatus(res)).toBe("ok");
            }
            expect(here()).toEqual(FILES);
            expect(onDosya()).toEqual(before);

            api.locked.clear();
            const after = await run(mode);
            expect(after.plan).toEqual([]);
            expect(after.locked.folders).toEqual([]);
            expect(here()).toEqual(FILES);
        });
    }

    it("what changed here meanwhile waits, and is carried out after the lock", async () => {
        await synced();
        api.locked.add(folderId("secret"));
        write("secret/a.txt", "a, edited while locked");
        write("secret/new.txt", "new");
        rmSync(join(root, "secret/deep/b.txt"));
        for (let i = 0; i < 2; i++) {
            const res = await run();
            expect(res.plan).toEqual([]);
            expect(res.locked).toEqual({ folders: ["secret"], waiting: 3 });
            expect(cycleStatus(res)).toBe("partial");
        }
        expect([...api.folders.values()].filter(f => f.name === "secret")).toHaveLength(1);
        api.locked.clear();
        await run();
        expect(onDosya()).toEqual({ "keep.txt": "keep", "other/c.txt": "c", "secret/a.txt": "a, edited while locked", "secret/new.txt": "new" });
    });

    it("the other folders are synced, and one that was really deleted is", async () => {
        await synced();
        api.locked.add(folderId("secret"));
        const gone = api.paths().get("other/c.txt")!;
        api.files.delete(gone);
        api.folders.delete(folderId("other"));
        write("keep.txt", "keep, edited");
        await run();
        expect(here()).toEqual({ "keep.txt": "keep, edited", "secret/a.txt": "a", "secret/deep/b.txt": "b" });
        expect(new TextDecoder().decode(api.objects.get(api.paths().get("keep.txt")!)!)).toBe("keep, edited");
    });

    it("a file that was moved out of it on dosya follows", async () => {
        await synced();
        const a = api.paths().get("secret/a.txt")!;
        api.moveRemoteFile(a, "other/a.txt");
        api.locked.add(folderId("secret"));
        await run();
        expect(here()).toEqual({ "keep.txt": "keep", "other/a.txt": "a", "other/c.txt": "c", "secret/deep/b.txt": "b" });
    });

    it("is recognised from the records of an earlier version, which knew no folders", async () => {
        await synced();
        saveState({ ...loadState("pr"), folders: {} });
        api.locked.add(folderId("secret"));
        for (let i = 0; i < 2; i++) expect((await run()).plan).toEqual([]);
        expect(here()).toEqual(FILES);
    });

    it("a folder inside a locked folder whose place is not known is kept too", async () => {
        write("secret/deep/b.txt", "b");
        write("keep.txt", "keep");
        write("more.txt", "more");
        await run();
        saveState({ ...loadState("pr"), folders: {} });
        api.locked.add(folderId("secret"));
        for (let i = 0; i < 2; i++) expect((await run()).plan).toEqual([]);
        expect(here()).toEqual({ "secret/deep/b.txt": "b", "keep.txt": "keep", "more.txt": "more" });
    });

    it("the synced folder itself: nothing at all is touched", async () => {
        write("a.txt", "a");
        write("sub/b.txt", "b");
        const top = api.addRemoteFolderPath("top");
        await run("two-way", top);
        api.locked.add(top);
        write("new.txt", "new");
        rmSync(join(root, "a.txt"));
        for (let i = 0; i < 2; i++) {
            const res = await run("two-way", top);
            expect(res.plan).toEqual([]);
            expect(res.locked).toEqual({ folders: [""], waiting: 2 });
        }
        expect(here()).toEqual({ "new.txt": "new", "sub/b.txt": "b" });
        expect(onDosya()).toEqual({ "top/a.txt": "a", "top/sub/b.txt": "b" });
    });

    it("an empty one is not built a second time for a file saved into it here", async () => {
        api.addRemoteFolderPath("empty");
        write("keep.txt", "keep");
        await run();
        api.locked.add(folderId("empty"));
        await run();
        write("empty/new.txt", "new");
        for (let i = 0; i < 2; i++) expect((await run()).plan).toEqual([]);
        expect([...api.folders.values()].map(f => f.name)).toEqual(["empty"]);
    });
});

describe("what is said about it", () => {
    it("one sentence, for one folder, several, and the whole pair", () => {
        expect(describeLockedFolders({ folders: [], waiting: 0 })).toBeNull();
        expect(describeLockedFolders({ folders: ["secret"], waiting: 0 })).toBe("the folder secret is locked on dosya. Its files stay as they are on both sides and are synced again when the lock is gone.");
        expect(describeLockedFolders({ folders: ["a", "b", "c", "d", "e"], waiting: 0 })).toBe("5 folders are locked on dosya (a, b, c and 2 more). Their files stay as they are on both sides and are synced again when the lock is gone.");
        expect(describeLockedFolders({ folders: [""], waiting: 0 })).toBe("the synced folder is locked on dosya. Its files stay as they are on both sides and are synced again when the lock is gone.");
        expect(describeLockedFolders({ folders: ["secret"], waiting: 2 })).toEndWith("when the lock is gone. 2 changes made here wait until then.");
    });

    it("sync watch says it once, and again when it changes", async () => {
        await synced();
        const report = watchReport("pr");
        expect(report(await run()).err).toEqual([]);
        api.locked.add(folderId("secret"));
        expect(report(await run()).err).toHaveLength(1);
        expect(report(await run()).err).toEqual([]);
        api.locked.add(folderId("other"));
        expect(report(await run()).err).toHaveLength(1);
        api.locked.clear();
        expect(report(await run()).err).toEqual([]);
    });
});
