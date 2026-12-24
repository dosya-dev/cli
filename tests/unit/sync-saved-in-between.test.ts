/**
 * A file that is saved while sync is at work: on dosya, between the listing and
 * the upload, or here, while its blocks are sent. Nothing is replaced unseen,
 * and no mixture of two versions is stored. And a listing without its files is
 * a broken answer, not an empty folder.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import * as config from "../../src/config";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { ConflictStrategy, SyncMode, SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let settings: { mockRestore(): void } | undefined;
const savedXdg = process.env.XDG_CONFIG_HOME;

const MB = 1024 * 1024;
const file = () => join(root, "doc.txt");
const here = () => Object.fromEntries(readdirSync(root).sort().map(n => [n, readFileSync(join(root, n), "utf8")]));
const onDosya = () => new TextDecoder().decode(api.objects.get(id())!);
const id = () => api.paths().get("doc.txt")!;
const version = () => api.files.get(id())!.current_version;
const run = (conflictStrategy: ConflictStrategy = "keep-both", syncMode: SyncMode = "two-way"): Promise<CycleResult> => {
    const pair: SyncPair = { id: "pr", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null, syncMode, conflictStrategy, excludes: [], pollIntervalMs: 15000 };
    return runCycle(new DosyaClient(api.base, "dos_test"), pair, false);
};
const blockWise = () => {
    settings = spyOn(config, "loadConfig").mockResolvedValue({ sync_delta: "true" } as config.DosyaConfig);
};
/** Run `act` once, when the first request to `path` comes in. */
const meanwhile = (path: string | RegExp, act: () => void) => {
    api.onRequest = (_method, asked) => {
        if (typeof path === "string" ? asked !== path : !path.test(asked)) return;
        api.onRequest = null;
        act();
    };
};

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-btw-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-btw-src-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
});
afterEach(() => {
    settings?.mockRestore();
    settings = undefined;
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

/** The ways a changed file goes up, and the request a colleague is faster than. */
const WAYS: [string, string, string, () => void][] = [
    ["in one request", "my edit", "/api/upload/file", () => {}],
    ["in two steps, before the upload is opened", "my edit".repeat(1.3 * MB), "/api/upload/init", () => {}],
    ["in two steps, while its bytes are on their way", "my edit".repeat(1.3 * MB), "/api/upload/sess", () => {}],
    ["in blocks", "my edit", "/api/sync/chunks/commit", blockWise],
];

describe.each(WAYS)("a file edited here and sent %s", (_way, edit, path, prepare) => {
    beforeEach(async () => {
        prepare();
        writeFileSync(file(), "first");
        await run();
        writeFileSync(file(), edit);
    });

    it("does not go over a version saved on dosya meanwhile, and the next run keeps both", async () => {
        meanwhile(new RegExp(`^${path}`), () => api.updateRemoteFile(id(), "from a colleague"));
        const r = await run();
        expect(onDosya()).toBe("from a colleague");
        expect(r.applied).toBe(0);
        expect(r.failures).toMatchObject([{ path: "doc.txt", pending: true }]);
        expect(r.failures[0]!.error).toContain("newer version");
        expect(here()).toEqual({ "doc.txt": edit });

        const next = await run();
        expect(next.conflicts).toBe(1);
        expect(onDosya()).toBe("from a colleague");
        expect(Object.values(here()).sort()).toEqual(["from a colleague", edit].sort());
    });

    it("goes up as always when nobody was faster", async () => {
        const r = await run();
        expect(r.failures).toEqual([]);
        expect(onDosya()).toBe(edit);
        expect(version()).toBe(2);
        expect((await run()).plan).toEqual([]);
    });
});

it("the newer side wins after such a meeting when the pair is set to that", async () => {
    writeFileSync(file(), "first");
    await run("last-write-wins");
    writeFileSync(file(), "my edit");
    meanwhile("/api/upload/file", () => api.updateRemoteFile(id(), "from a colleague"));
    await run("last-write-wins");
    expect(onDosya()).toBe("from a colleague");
    // The clock of the test server is in 1970: the file here is the later one.
    expect((await run("last-write-wins")).failures).toEqual([]);
    expect(onDosya()).toBe("my edit");
    expect(version()).toBe(3);
});

it("push still makes dosya like this folder", async () => {
    writeFileSync(file(), "first");
    await run("keep-both", "push");
    writeFileSync(file(), "my edit");
    meanwhile("/api/upload/file", () => api.updateRemoteFile(id(), "from a colleague"));
    expect((await run("keep-both", "push")).failures).toEqual([]);
    expect(onDosya()).toBe("my edit");
});

describe("a file that is saved here while its blocks are sent", () => {
    const old = "old ".repeat(MB), now = "new ".repeat(MB);
    beforeEach(async () => {
        blockWise();
        writeFileSync(file(), "first");
        await run();
        writeFileSync(file(), old);
    });

    it("is not stored as a mixture, and goes up whole with the next run", async () => {
        meanwhile("/api/sync/chunks/missing", () => writeFileSync(file(), now));
        const r = await run();
        expect(onDosya()).toBe("first");
        expect(r.applied).toBe(0);
        expect(r.failures).toMatchObject([{ path: "doc.txt" }]);
        expect(r.failures[0]!.error).toContain("changed");

        expect((await run()).failures).toEqual([]);
        expect(onDosya()).toBe(now);
    });

    it("is not recorded as synced when it changed after its last block", async () => {
        meanwhile("/api/sync/chunks/commit", () => writeFileSync(file(), now));
        const r = await run();
        expect(onDosya()).toBe(old);
        expect(r.failures).toMatchObject([{ path: "doc.txt" }]);
        expect((await run()).failures).toEqual([]);
        expect(onDosya()).toBe(now);
        expect(Object.keys(here())).toEqual(["doc.txt"]);
    });

    it("counts as sent when only its attributes were touched", async () => {
        meanwhile("/api/sync/chunks/commit", () => chmodSync(file(), 0o600));
        expect((await run()).failures).toEqual([]);
        expect(onDosya()).toBe(old);
    });
});

describe.each(["files", "folders"])("a listing without its %s", (field) => {
    it.each<SyncMode>(["two-way", "push", "pull"])("stops a %s run and deletes nothing", async (mode) => {
        for (const n of ["a.txt", "b.txt", "c.txt", "d.txt"]) writeFileSync(join(root, n), n);
        await run();
        mkdirSync(join(root, "sub"));
        writeFileSync(join(root, "sub", "e.txt"), "e");
        await run();
        const before = [...api.paths().keys()].sort();
        const listing: Record<string, unknown> = {
            ok: true, hasMore: false, nextCursor: null, folders: [...api.folders.values()],
            files: [...api.files.values()],
        };
        delete listing[field];
        api.onRequest = (_m, path) => (path === "/api/sync/snapshot" ? Response.json(listing) : undefined);
        await expect(run("keep-both", mode)).rejects.toThrow("list of files");
        api.onRequest = null;
        expect([...api.paths().keys()].sort()).toEqual(before);
        expect(readdirSync(root).sort()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "sub"]);
        expect((await run()).plan).toEqual([]);
    });
});
