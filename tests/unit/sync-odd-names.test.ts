/**
 * Names the engine used to stumble over: one as long as a disk allows, which
 * left no room for the temporary file or the conflicted copy next to it, and
 * two that only look alike once every rule of case is applied to them.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { diskKey } from "../../src/sync/config";
import { runCycle } from "../../src/sync/engine";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { ConflictStrategy, SyncMode } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
const savedXdg = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-odd-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-odd-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

const here = () => Object.fromEntries(readdirSync(root).map(n => [n.normalize("NFC"), readFileSync(join(root, n), "utf8")]));
const run = (syncMode: SyncMode = "two-way", conflictStrategy: ConflictStrategy = "keep-both") => runCycle(new DosyaClient(api.base, "dos_test"), {
    id: "odd", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null, syncMode, conflictStrategy, excludes: [], pollIntervalMs: 15000,
}, false);

describe("a name as long as the disk allows", () => {
    const long = `${"n".repeat(251)}.txt`;

    it("is downloaded, and a new version of it as well", async () => {
        const id = api.addRemoteFile(long, "one");
        expect((await run()).failures).toEqual([]);
        expect(here()).toEqual({ [long]: "one" });
        api.objects.set(id, new TextEncoder().encode("two, longer"));
        Object.assign(api.files.get(id)!, { size_bytes: 11, current_version: 2, updated_at: 9_999_999_999, content_hash: new Bun.CryptoHasher("sha256").update("two, longer").digest("hex") });
        expect((await run()).failures).toEqual([]);
        expect(here()).toEqual({ [long]: "two, longer" });
    });

    it("is kept as a conflicted copy with a shorter name", async () => {
        api.addRemoteFile(long, "from dosya");
        writeFileSync(join(root, long), "written here");
        const r = await run();
        expect(r.failures).toEqual([]);
        expect(r.conflicts).toBe(1);
        const files = here();
        expect(files[long]).toBe("from dosya");
        const copy = Object.keys(files).find(n => n !== long)!;
        expect(copy).toMatch(/^n+ \(conflicted copy\)\.txt$/);
        expect(copy.length).toBe(255);
        expect(files[copy]).toBe("written here");
        await run();
        expect((await run()).plan).toEqual([]);
    });
});

describe("the dotless i", () => {
    it("is another letter than i to every disk", async () => {
        expect(diskKey("SINIR/sınır.txt", true)).toBe("sinir/sınır.txt");
        api.addRemoteFile("sınır.txt", "border");
        api.addRemoteFile("sinir.txt", "nerve");
        const r = await run();
        expect(r.failures).toEqual([]);
        expect(here()).toEqual({ "sınır.txt": "border", "sinir.txt": "nerve" });
        writeFileSync(join(root, "ılık.txt"), "warm");
        writeFileSync(join(root, "ilik.txt"), "marrow");
        expect((await run()).failures).toEqual([]);
        expect([...api.files.values()].map(f => f.name).sort()).toEqual(["ilik.txt", "sinir.txt", "sınır.txt", "ılık.txt"].sort());
    });
    it("the names a disk joins are still found", () => {
        for (const [a, b] of [["A.txt", "a.txt"], ["\u00e9", "e\u0301"], ["ma\u1e9e", "mass"], ["\u017fh", "sh"], ["\u0130", "i\u0307"]]) {
            expect(diskKey(a, true)).toBe(diskKey(b, true));
        }
        expect(diskKey("A.txt", false)).not.toBe(diskKey("a.txt", false));
    });
});
