/**
 * A folder renamed on dosya in upper and lower case only. A disk that folds
 * case kept the old spelling, so the next run took each file for one that was
 * deleted under one name and new under the other: two-way deleted and uploaded
 * the folder again, and a pull failed on every run.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { pairId, probeCaseInsensitive, resetCaseProbeCache } from "../../src/sync/config";
import { runCycle } from "../../src/sync/engine";
import { spellFolders } from "../../src/sync/executor";
import { cycleStatus } from "../../src/sync/outcome";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncMode, SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let base: string;
let root: string;
let oldConfig: string | undefined;

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-case-")));
    root = join(base, "docs");
    mkdirSync(root);
    oldConfig = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(base, "xdg");
    api = startFakeSyncApi({ hashes: true });
    api.install();
    resetCaseProbeCache();
});
afterEach(() => {
    api.stop();
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    rmSync(base, { recursive: true, force: true });
});

const tree = (dir = ""): string[] => readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap(e => { const path = dir ? `${dir}/${e.name}` : e.name; return e.isDirectory() ? tree(path) : [path]; }).sort();
const onDosya = () => [...api.paths().keys()].sort();
const ids = () => [...api.files.keys()].sort();
const folder = (name: string) => [...api.folders.values()].find(f => f.name === name)!;
const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };

function syncing(syncMode: SyncMode, excludes: string[] = []) {
    const pair: SyncPair = {
        id: pairId(root, "ws_case:"), local: root, remoteWorkspaceId: "ws_case", remoteFolderId: null, syncMode,
        conflictStrategy: "keep-both", excludes, pollIntervalMs: 15_000,
    };
    return async () => {
        const res = await runCycle(new DosyaClient(api.base, "dos_test"), pair, false);
        return { status: cycleStatus(res) as string, kinds: res.plan.map(a => a.kind as string).sort(), failures: res.failures as unknown[] };
    };
}
const QUIET = { status: "ok", kinds: [], failures: [] };

describe.each(["two-way", "pull", "pull-safe"] as SyncMode[])("a folder renamed on dosya only in case (%s)", mode => {
    it("gets the new spelling here, and every file stays the one it was", async () => {
        for (const [path, text] of [["Photos/a.txt", "one"], ["Photos/Trip/b.txt", "two"], ["k.txt", "k"]]) api.addRemoteFile(path, text);
        const run = syncing(mode, ["*.tmp"]);
        await run();
        put("Photos/Trip/mine.tmp", "ignored");
        const before = ids();

        folder("Photos").name = "photos";
        folder("Trip").name = "TRIP";
        expect(await run()).toEqual({ status: "ok", kinds: ["move-local", "move-local"], failures: [] });
        expect(tree()).toEqual(["k.txt", "photos/TRIP/b.txt", "photos/TRIP/mine.tmp", "photos/a.txt"]
            .filter(path => folds() || !path.endsWith(".tmp")).concat(folds() ? [] : ["Photos/Trip/mine.tmp"]).sort());
        expect(await run()).toEqual(QUIET);
        expect(ids()).toEqual(before);
        expect(onDosya()).toEqual(["k.txt", "photos/TRIP/b.txt", "photos/a.txt"]);
    });
});

const folds = () => probeCaseInsensitive(root);

describe("other renames in case only", () => {
    it("with a new version and a new file in the folder", async () => {
        api.addRemoteFile("Photos/a.txt", "one");
        const run = syncing("two-way");
        await run();
        folder("Photos").name = "photos";
        api.addRemoteFile("photos/new.txt", "new");
        api.updateRemoteFile(ids()[0]!, "one, changed");
        expect(await run()).toMatchObject({ status: "ok", failures: [] });
        expect(await run()).toEqual(QUIET);
        expect(tree()).toEqual(["photos/a.txt", "photos/new.txt"]);
        expect(readFileSync(join(root, "photos/a.txt"), "utf8")).toBe("one, changed");
        expect(onDosya()).toEqual(tree());
    });

    it("a folder here with files of its own takes the server's spelling", async () => {
        put("Photos/mine.tmp", "ignored");
        api.addRemoteFile("photos/new.txt", "new");
        const run = syncing("pull", ["*.tmp"]);
        expect(await run()).toMatchObject({ status: "ok", failures: [] });
        expect(await run()).toEqual(QUIET);
        expect(tree()).toEqual(folds() ? ["photos/mine.tmp", "photos/new.txt"] : ["Photos/mine.tmp", "photos/new.txt"]);
    });

    it("made here: nothing is lost, both sides end with the new spelling", async () => {
        put("Photos/a.txt", "one");
        put("Photos/b.txt", "two");
        for (const other of ["c", "d", "e"]) put(`${other}.txt`, other); // more than half of it at once is held back
        const run = syncing("two-way");
        await run();
        renameSync(join(root, "Photos"), join(root, "photos"));
        await run();
        await run();
        expect(await run()).toEqual(QUIET);
        expect(tree()).toEqual(["c.txt", "d.txt", "e.txt", "photos/a.txt", "photos/b.txt"]);
        expect([...api.files.values()].map(f => f.name).sort()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
        expect(readFileSync(join(root, "photos/b.txt"), "utf8")).toBe("two");
    });

    it("a pull that was left with the old spelling syncs again", async () => {
        if (!folds()) return; // two folders there
        api.addRemoteFile("Photos/a.txt", "one");
        const run = syncing("pull");
        await run();
        folder("Photos").name = "photos";
        await run();
        renameSync(join(root, "photos"), join(root, "Photos")); // what an earlier version left
        expect(await run()).toEqual(QUIET);
        api.files.get(ids()[0])!.name = "c.txt";
        expect((await run()).status).toBe("ok");
        expect(tree()).toEqual(["photos/c.txt"]);
    });
});

it("only a folder that is the same one on disk gets another spelling", () => {
    put("Photos/a.txt", "one");
    put("other/b.txt", "two");
    spellFolders(root, "OTHER/none");
    spellFolders(root, "missing/deep".split("/")[0]!);
    expect(tree()).toEqual(folds() ? ["OTHER/b.txt", "Photos/a.txt"] : ["Photos/a.txt", "other/b.txt"]);
});

it("another disk at the same path is asked again how it treats case", () => {
    const [link, elsewhere] = [join(base, "disk"), process.platform === "linux" ? "/dev/shm" : "/dev"];
    if (process.platform === "win32") return;
    symlinkSync(root, link);
    put("Word.txt", "x");
    expect(probeCaseInsensitive(link)).toBe(probeCaseInsensitive(root));
    unlinkSync(link);
    symlinkSync(elsewhere, link);
    const kept = probeCaseInsensitive(link);
    resetCaseProbeCache();
    expect(kept).toBe(probeCaseInsensitive(link));
});
