/**
 * "Optimise Mac Storage" on macOS 13 and older takes a file off the disk and
 * leaves a small ".photo.jpg.icloud" in its place. The file is not deleted, so
 * nothing is deleted on dosya, and the stand-in is not uploaded.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { cycleStatus } from "../../src/sync/outcome";
import type { SyncMode, SyncPair } from "../../src/sync/types";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";

let api: FakeSyncApi;
let root: string;
let cfg: string;
const savedXdg = process.env.XDG_CONFIG_HOME;

const run = (syncMode: SyncMode): Promise<CycleResult> => {
    const pair: SyncPair = { id: "pr", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null, syncMode, conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000 };
    return runCycle(new DosyaClient(api.base, "dos_test"), pair, false);
};
const save = (rel: string, body: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
const standIn = (rel: string) => join(root, dirname(rel), `.${basename(rel)}.icloud`);
const inIcloud = (rel: string) => join(cfg, `icloud-${basename(rel)}`);
const evict = (rel: string) => { renameSync(join(root, rel), inIcloud(rel)); writeFileSync(standIn(rel), "bplist00 stand-in"); };
const onDosya = () => [...api.paths().keys()].sort();

const FILES = ["Report.pages/Data/1.bin", "Report.pages/index.xml", ...Array.from({ length: 12 }, (_, i) => `photo-${i + 10}.jpg`)];

beforeEach(async () => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-icl-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-icl-src-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
    for (const rel of FILES) save(rel, `content of ${rel}`);
    await run("two-way");
    expect(onDosya()).toEqual(FILES);
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("a file iCloud took off the disk", () => {
    for (const mode of ["two-way", "push", "push-safe", "pull"] as SyncMode[]) {
        it(`${mode}: stays on dosya, and is in step again when it is back`, async () => {
            for (const rel of ["photo-10.jpg", "photo-11.jpg", "Report.pages"]) evict(rel);
            for (let i = 0; i < 2; i++) {
                const res = await run(mode);
                expect(res.plan).toEqual([]);
                expect(res.heldBack.count).toBe(0);
            }
            expect(onDosya()).toEqual(FILES);

            rmSync(standIn("photo-10.jpg"));
            renameSync(inIcloud("photo-10.jpg"), join(root, "photo-10.jpg"));
            expect((await run(mode)).plan).toEqual([]);
        });
    }

    it("one that never was on dosya is named, one that is there is not", async () => {
        evict("photo-10.jpg");
        save("new.jpg", "never synced");
        evict("new.jpg");
        save("Album/new.jpg", "never synced");
        evict("Album");
        const res = await run("two-way");
        expect(res.skippedLocal.map(s => [s.path, s.reason])).toEqual([["Album", "in-icloud"], ["new.jpg", "in-icloud"]]);
        expect(cycleStatus(res)).toBe("partial");
        expect(onDosya()).toEqual(FILES);
        expect((await run("pull")).skippedLocal).toEqual([]);
    });

    it("a real deletion next to it is carried out", async () => {
        evict("photo-10.jpg");
        unlinkSync(join(root, "photo-11.jpg"));
        await run("two-way");
        expect(onDosya()).toEqual(FILES.filter(rel => rel !== "photo-11.jpg"));
    });

    it("files of one's own with such an ending are uploaded", async () => {
        save("x.icloud", "mine");
        save(".icloud", "mine too");
        save(".work.icloud/b.txt", "b");
        await run("two-way");
        expect(onDosya()).toEqual([...FILES, "x.icloud", ".icloud", ".work.icloud/b.txt"].sort());
    });
});
