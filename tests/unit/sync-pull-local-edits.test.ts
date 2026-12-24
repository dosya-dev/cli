/**
 * A pair that only downloads: what was changed here stays here, and the run
 * says so. A file that was here before the first run was never compared with
 * the one on dosya, so it is never replaced without a copy.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { describeLocalEdits } from "../../src/sync/local-edits";
import { cycleStatus } from "../../src/sync/outcome";
import { watchReport } from "../../src/sync/watch";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { ConflictStrategy, SyncMode, SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
const savedXdg = process.env.XDG_CONFIG_HOME;

const write = (rel: string, body: string) => writeFileSync(join(root, rel), body);
const here = () => Object.fromEntries(readdirSync(root).sort().map(n => [n, readFileSync(join(root, n), "utf8")]));
const run = (syncMode: SyncMode, conflictStrategy: ConflictStrategy = "last-write-wins", dryRun = false): Promise<CycleResult> => {
    const pair: SyncPair = { id: "pr", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null, syncMode, conflictStrategy, excludes: [], pollIntervalMs: 15000 };
    return runCycle(new DosyaClient(api.base, "dos_test"), pair, dryRun);
};
const server = (hashes: boolean) => {
    api?.stop();
    api = startFakeSyncApi({ hashes });
    api.install();
};

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-ple-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-ple-src-"));
    server(true);
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

const MODES: SyncMode[] = ["pull", "pull-safe"];
const STRATEGIES: ConflictStrategy[] = ["last-write-wins", "keep-both"];
const SETUPS = MODES.flatMap(mode => STRATEGIES.map(strategy => ({ mode, strategy })));

describe.each(SETUPS)("$mode, $strategy: a file that was here before the first run", ({ mode, strategy }) => {
    it.each([true, false])("is kept as a copy when it differs (the server knows checksums: %p)", async (hashes) => {
        server(hashes);
        api.addRemoteFile("a.txt", "from dosya");
        write("a.txt", "my own old notes");
        const r = await run(mode, strategy);
        expect(r.failures).toEqual([]);
        expect(r.conflicts).toBe(1);
        expect(here()).toEqual({ "a (conflicted copy).txt": "my own old notes", "a.txt": "from dosya" });
        expect((await run(mode, strategy)).plan).toEqual([]);
    });

    it.each([true, false])("is kept when it has the same size (the server knows checksums: %p)", async (hashes) => {
        server(hashes);
        api.addRemoteFile("a.txt", "AAAA");
        write("a.txt", "BBBB");
        await run(mode, strategy);
        expect(here()).toEqual({ "a (conflicted copy).txt": "BBBB", "a.txt": "AAAA" });
    });

    it.each([true, false])("gets no copy when it is the same (the server knows checksums: %p)", async (hashes) => {
        server(hashes);
        api.addRemoteFile("a.txt", "the same");
        write("a.txt", "the same");
        const r = await run(mode, strategy);
        expect(r.failures).toEqual([]);
        expect(r.conflicts).toBe(0);
        expect(here()).toEqual({ "a.txt": "the same" });
        expect((await run(mode, strategy)).plan).toEqual([]);
    });
});

it("two-way with last-write-wins stays as it was: the newer side wins", async () => {
    api.addRemoteFile("a.txt", "from dosya");
    write("a.txt", "newer here");
    await run("two-way");
    expect(here()).toEqual({ "a.txt": "newer here" });
});

describe.each(MODES)("%s: a file edited here", (mode) => {
    beforeEach(async () => {
        for (const n of ["a.txt", "b.txt", "c.txt"]) api.addRemoteFile(n, n);
        await run(mode);
    });

    it("is named by every run, which is still a clean one", async () => {
        write("b.txt", "edited");
        write("a.txt", "edited, too");
        for (let i = 0; i < 2; i++) {
            const r = await run(mode);
            expect(r.localEdits).toEqual({ paths: ["a.txt", "b.txt"], keepBoth: false });
            expect(r.plan).toEqual([]);
            expect(cycleStatus(r)).toBe("ok");
        }
        expect((await run(mode, "last-write-wins", true)).localEdits.paths).toEqual(["a.txt", "b.txt"]);
    });

    it("is not named when only its time changed, or when it is back as it was", async () => {
        write("a.txt", "a.txt");
        expect((await run(mode)).localEdits.paths).toEqual([]);
        write("b.txt", "edited");
        expect((await run(mode)).localEdits.paths).toEqual(["b.txt"]);
        write("b.txt", "b.txt");
        expect((await run(mode)).localEdits.paths).toEqual([]);
    });

    it("is said once by a watcher, and again when it changes", async () => {
        const report = watchReport("pr");
        const said = async () => report(await run(mode)).err.join("\n");
        expect(await said()).toBe("");
        write("a.txt", "edited");
        expect(await said()).toContain("1 file changed on this computer and differs from dosya: a.txt.");
        expect(await said()).toBe("");
        write("b.txt", "edited");
        expect(await said()).toContain("a.txt, b.txt");
        write("a.txt", "a.txt");
        write("b.txt", "b.txt");
        expect(await said()).toBe("");
        write("a.txt", "edited");
        expect(await said()).toContain("a.txt");
    });
});

it("other modes upload the edit and say nothing", async () => {
    write("a.txt", "a");
    await run("two-way");
    write("a.txt", "edited");
    const r = await run("two-way");
    expect(r.localEdits.paths).toEqual([]);
    expect(r.applied).toBe(1);
});

it("the sentence says what happens next", () => {
    const paths = ["a", "b", "c", "d", "e", "f"];
    expect(describeLocalEdits({ paths: [], keepBoth: true })).toBeNull();
    expect(describeLocalEdits({ paths, keepBoth: true })).toContain("6 files changed on this computer and differ from dosya: a, b, c, d, e (+1 more).");
    expect(describeLocalEdits({ paths, keepBoth: true })).toContain("conflicted copy");
    expect(describeLocalEdits({ paths, keepBoth: false })).toContain("dosya's version replaces it");
});
