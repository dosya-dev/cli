/**
 * State files written by earlier versions hold records of files that were
 * never compared: a file replaced on dosya was written down as synced with the
 * old copy here. The server stores exactly the bytes it is sent, so a record
 * whose two sizes differ cannot be the record of one file on both sides.
 * Nothing is deleted on the word of such a record, on neither side, and once
 * the server sends a checksum for the file, the two are compared and brought
 * together again.
 *
 * Two honest cases have two sizes as well: a file that was saved again while
 * it was being uploaded, and one whose size the server has wrong on record.
 * They must not start copying in circles.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleOptions, type CycleResult } from "../../src/sync/engine";
import { cycleStatus, exitCodeForStatuses } from "../../src/sync/outcome";
import { loadState, saveState } from "../../src/sync/state";
import { EXIT } from "../../src/output";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { ConflictStrategy, SyncFileRecord, SyncMode, SyncPair, SyncProgress } from "../../src/sync/types";

const STRATEGIES: ConflictStrategy[] = ["last-write-wins", "keep-both"];
const NEW_REPORT = "the colleague's new report";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
let seq = 0;
const savedXdg = process.env.XDG_CONFIG_HOME;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_old_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => writeFileSync(at(rel), body);
function here(): Record<string, string> {
    return Object.fromEntries(readdirSync(root).sort().map(name => [name, readFileSync(at(name), "utf8")]));
}
function onDosya(): Record<string, string> {
    return Object.fromEntries([...api.paths()].sort().map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
}
const kinds = (res: CycleResult) => res.plan.map(a => a.kind);
const idOf = (rel: string) => api.paths().get(rel)!;

function run(pair: SyncPair, edit?: () => void, opts: CycleOptions = {}): Promise<CycleResult> {
    let done = false;
    return runCycle(client, pair, false, (ev: SyncProgress) => {
        if (ev.kind === "plan" && edit && !done) { done = true; edit(); }
    }, { retryPermanent: true, ...opts });
}
async function expectQuiet(pair: SyncPair, runs = 2): Promise<void> {
    for (let i = 0; i < runs; i++) {
        const res = await run(pair);
        expect(res.plan).toEqual([]);
        expect(res.failures).toEqual([]);
        expect(res.diverged).toEqual([]);
        expect(exitCodeForStatuses([cycleStatus(res)])).toBe(EXIT.OK);
    }
}
function freshServer(options: Parameters<typeof startFakeSyncApi>[0] = {}): void {
    api?.stop();
    api = startFakeSyncApi(options);
    api.install();
    client = new DosyaClient(api.base, "dos_test");
}

/** Two unrelated files and report.txt in sync, so that one odd record is not "every tracked file". */
async function synced(pair: SyncPair): Promise<void> {
    write("keep.txt", "stays");
    write("k2.txt", "stays too");
    write("report.txt", "first draft");
    expect((await run({ ...pair, syncMode: "two-way" })).failures).toEqual([]);
}
/** Change one record the way an earlier version would have written it. */
function rewrite(pair: SyncPair, remoteId: string, change: Partial<SyncFileRecord>): void {
    const state = loadState(pair.id);
    state.files[remoteId] = { ...state.files[remoteId], ...change };
    saveState(state);
}
/**
 * The colleague replaced report.txt on dosya, and an earlier version ran once:
 * it recorded the new file with the size and time of the old copy here.
 */
async function replacedAndRecordedUnseen(pair: SyncPair): Promise<string> {
    await synced(pair);
    const oldId = idOf("report.txt");
    const id = api.replaceRemoteFile("report.txt", NEW_REPORT);
    const state = loadState(pair.id);
    const f = api.files.get(id)!;
    state.files[id] = { ...state.files[oldId], remoteId: id, remoteSize: f.size_bytes, remoteUpdatedAt: f.updated_at, remoteVersion: f.current_version };
    delete state.files[oldId];
    saveState(state);
    return id;
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-old-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-old-src-"));
    freshServer();
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

for (const conflictStrategy of STRATEGIES) {
    describe(`a file that was recorded without being compared (two-way, ${conflictStrategy})`, () => {
        it("the earlier version removed the copy here: the new file comes down, and stays on dosya", async () => {
            const pair = makePair({ conflictStrategy });
            await replacedAndRecordedUnseen(pair);
            rmSync(at("report.txt"));

            const res = await run(pair);
            expect(kinds(res)).toEqual(["download-new"]);
            expect(here()["report.txt"]).toBe(NEW_REPORT);
            expect(onDosya()["report.txt"]).toBe(NEW_REPORT);
            await expectQuiet(pair);

            // From here on a deletion means what it says.
            rmSync(at("report.txt"));
            expect(kinds(await run(pair))).toEqual(["delete-remote"]);
            expect(onDosya()["report.txt"]).toBeUndefined();
        });

        it("the file is deleted on dosya: the copy here goes up instead of being deleted", async () => {
            const pair = makePair({ conflictStrategy });
            const id = await replacedAndRecordedUnseen(pair);
            api.files.delete(id);

            const res = await run(pair);
            expect(kinds(res)).toEqual(["upload-new"]);
            expect(here()["report.txt"]).toBe("first draft");
            expect(onDosya()["report.txt"]).toBe("first draft");
            await expectQuiet(pair);
        });

        it("both files are there, and the server has no checksum to tell them apart: neither is changed", async () => {
            const pair = makePair({ conflictStrategy });
            await replacedAndRecordedUnseen(pair);
            await expectQuiet(pair, 3);
            expect(here()["report.txt"]).toBe("first draft");
            expect(onDosya()["report.txt"]).toBe(NEW_REPORT);
        });

        it("many of them: every file comes back, and none is held back as a mass deletion", async () => {
            const pair = makePair({ conflictStrategy });
            const names = Array.from({ length: 12 }, (_, i) => `r${i}.txt`);
            for (const name of names) write(name, `draft of ${name}`);
            expect((await run(pair)).failures).toEqual([]);
            for (const name of names) {
                rewrite(pair, idOf(name), { localSize: 3 });
                rmSync(at(name));
            }
            const res = await run(pair);
            expect(res.heldBack.count).toBe(0);
            expect(Object.keys(here()).sort()).toEqual([...names].sort());
            expect(onDosya()).toEqual(here());
            await expectQuiet(pair);
        });
    });
}

/** The file here was last saved before (or after) the server's copy; the fake server's clock starts at 1000. */
function savedHere(pair: SyncPair, id: string, when: "before" | "after"): void {
    const at1970 = new Date(when === "before" ? 500_000 : 9_000_000);
    utimesSync(at("report.txt"), at1970, at1970);
    rewrite(pair, id, { localMtimeMs: at1970.getTime() });
}
const COPY = "report (conflicted copy).txt";
const others = { "k2.txt": "stays too", "keep.txt": "stays" };

describe("a file that was recorded without being compared, once the server sends checksums", () => {
    beforeEach(() => freshServer({ hashes: true }));

    for (const conflictStrategy of STRATEGIES) {
        it(`two-way, ${conflictStrategy}: the server's file is the later one: it comes down, and the copy here is kept under another name`, async () => {
            const pair = makePair({ conflictStrategy });
            savedHere(pair, await replacedAndRecordedUnseen(pair), "before");
            const res = await run(pair);
            expect(kinds(res)).toEqual(["conflict"]);
            expect(res.failures).toEqual([]);
            expect(here()).toEqual({ ...others, "report.txt": NEW_REPORT, [COPY]: "first draft" });
            await run(pair); // the copy goes up
            await expectQuiet(pair);
            expect(onDosya()).toEqual(here());
        });
    }

    it("two-way, last-write-wins: the file here is the later one: it goes up as a new version", async () => {
        const pair = makePair();
        const id = await replacedAndRecordedUnseen(pair);
        savedHere(pair, id, "after");
        expect(kinds(await run(pair))).toEqual(["upload-update"]);
        expect(api.files.get(id)!.current_version).toBe(2); // the other one stays in its history
        await expectQuiet(pair);
        expect(here()).toEqual({ ...others, "report.txt": "first draft" });
        expect(onDosya()).toEqual(here());
    });

    it("two-way, keep-both: the file here is the later one: both are kept", async () => {
        const pair = makePair({ conflictStrategy: "keep-both" });
        savedHere(pair, await replacedAndRecordedUnseen(pair), "after");
        expect(kinds(await run(pair))).toEqual(["conflict"]);
        await run(pair);
        await expectQuiet(pair);
        expect(here()).toEqual({ ...others, "report.txt": NEW_REPORT, [COPY]: "first draft" });
        expect(onDosya()).toEqual(here());
    });

    for (const syncMode of ["pull", "pull-safe"] as SyncMode[]) {
        for (const conflictStrategy of STRATEGIES) {
            it(`${syncMode}, ${conflictStrategy}: the server's file is the later one: it comes down, and nothing here is lost`, async () => {
                const pair = makePair({ syncMode, conflictStrategy });
                savedHere(pair, await replacedAndRecordedUnseen(pair), "before");
                expect(kinds(await run(pair))).toEqual(["conflict"]);
                await expectQuiet(pair);
                expect(here()).toEqual({ ...others, "report.txt": NEW_REPORT, [COPY]: "first draft" });
                expect(onDosya()).toEqual({ ...others, "report.txt": NEW_REPORT });
            });

            // Every edit in a pair that only downloads was recorded like this.
            it(`${syncMode}, ${conflictStrategy}: an edit made here stays where it is until the server has a new version`, async () => {
                const pair = makePair({ syncMode, conflictStrategy });
                await synced(pair);
                const id = idOf("report.txt");
                write("report.txt", "my own settings for this computer");
                rewrite(pair, id, { localSize: statSync(at("report.txt")).size });
                savedHere(pair, id, "after");
                await expectQuiet(pair, 3);
                expect(here()).toEqual({ ...others, "report.txt": "my own settings for this computer" });

                api.updateRemoteFile(id, NEW_REPORT);
                expect(kinds(await run(pair))).toEqual([conflictStrategy === "keep-both" ? "conflict" : "download-update"]);
                await expectQuiet(pair);
                expect(here()["report.txt"]).toBe(NEW_REPORT);
            });
        }
    }

    it("a dry run says what the run will do, and does nothing", async () => {
        const pair = makePair();
        savedHere(pair, await replacedAndRecordedUnseen(pair), "before");
        const before = here();
        const res = await runCycle(client, pair, true);
        expect(kinds(res)).toEqual(["conflict"]);
        expect(here()).toEqual(before);
    });

    it("the file was renamed on dosya as well: the server's version arrives under its new name", async () => {
        const pair = makePair();
        const id = await replacedAndRecordedUnseen(pair);
        savedHere(pair, id, "before");
        api.moveRemoteFile(id, "report-2025.txt");
        expect((await run(pair)).failures).toEqual([]);
        await run(pair);
        await expectQuiet(pair);
        expect(here()).toEqual({ ...others, "report-2025.txt": NEW_REPORT, [COPY]: "first draft" });
        expect(onDosya()).toEqual(here());
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("the file here cannot be read: neither is changed until it can", async () => {
        const pair = makePair();
        savedHere(pair, await replacedAndRecordedUnseen(pair), "before");
        chmodSync(at("report.txt"), 0o000);
        await expectQuiet(pair);
        chmodSync(at("report.txt"), 0o644);
        expect(readdirSync(root).sort()).toEqual(["k2.txt", "keep.txt", "report.txt"]);
        expect(kinds(await run(pair))).toEqual(["conflict"]);
        expect(here()).toEqual({ ...others, "report.txt": NEW_REPORT, [COPY]: "first draft" });
    });
});

describe("a file whose size the server has wrong on record", () => {
    /** The same bytes on both sides; the listing, and so the record of an earlier version, names another size. */
    async function wrongSizeOnRecord(pair: SyncPair): Promise<string> {
        await synced(pair);
        const id = idOf("report.txt");
        api.files.get(id)!.size_bytes = 4711;
        rewrite(pair, id, { remoteSize: 4711 });
        savedHere(pair, id, "before");
        return id;
    }

    for (const syncMode of ["two-way", "push", "push-safe", "pull", "pull-safe"] as SyncMode[]) {
        it(`${syncMode}: nothing is copied, and nothing is said`, async () => {
            freshServer({ hashes: true });
            const pair = makePair({ syncMode, conflictStrategy: "keep-both" });
            await wrongSizeOnRecord(pair);
            await expectQuiet(pair, 3);
            expect(here()).toEqual({ ...others, "report.txt": "first draft" });
            expect(onDosya()).toEqual(here());
        });
    }

    it("is read once, not on every run", async () => {
        freshServer({ hashes: true });
        const pair = makePair();
        const id = await wrongSizeOnRecord(pair);
        await run(pair);
        // Another file with the same size and time in its place: only a second look at the bytes could tell.
        write("report.txt", "FIRST DRAFT");
        savedHere(pair, id, "before");
        await expectQuiet(pair);
    });

    it("compared once, it counts as synced: a deletion on either side is passed on", async () => {
        for (const side of ["here", "on dosya"]) {
            freshServer({ hashes: true });
            const pair = makePair();
            const id = await wrongSizeOnRecord(pair);
            await run(pair);
            if (side === "here") rmSync(at("report.txt"));
            else api.files.delete(id);
            expect(kinds(await run(pair)), side).toEqual([side === "here" ? "delete-remote" : "delete-local"]);
            await expectQuiet(pair);
            expect(here()).toEqual(others);
            expect(onDosya()).toEqual(others);
        }
    });
});

describe("two records for one file here", () => {
    /**
     * The colleague replaced report.txt while it was edited here. The upload
     * was refused, so an earlier version kept the old record, and wrote the new
     * file down next to it with the size and time of the edited copy.
     */
    async function replacedWhileEdited(pair: SyncPair, mtime: Date): Promise<string> {
        await synced(pair);
        const oldRecord = loadState(pair.id).files[idOf("report.txt")];
        const id = api.replaceRemoteFile("report.txt", NEW_REPORT);
        write("report.txt", "my afternoon of work");
        utimesSync(at("report.txt"), mtime, mtime);
        const st = statSync(at("report.txt"));
        const f = api.files.get(id)!;
        const state = loadState(pair.id);
        state.files[id] = {
            ...oldRecord, remoteId: id, remoteSize: f.size_bytes, remoteUpdatedAt: f.updated_at, remoteVersion: f.current_version,
            localSize: st.size, localMtimeMs: st.mtimeMs,
        };
        saveState(state);
        return id;
    }

    it("keep-both: both versions are kept", async () => {
        const pair = makePair({ conflictStrategy: "keep-both" });
        const id = await replacedWhileEdited(pair, new Date());
        const res = await run(pair);
        expect(res.failures).toEqual([]);
        expect(here()["report.txt"]).toBe(NEW_REPORT);
        expect(here()["report (conflicted copy).txt"]).toBe("my afternoon of work");
        expect(Object.values(loadState(pair.id).files).filter(r => r.localPath === "report.txt").map(r => r.remoteId)).toEqual([id]);
        await run(pair); // the copy goes up
        await expectQuiet(pair);
        expect(onDosya()).toEqual(here());
    });

    it("last-write-wins: the later one wins, and the pair is quiet again", async () => {
        const pair = makePair();
        const id = await replacedWhileEdited(pair, new Date());
        expect(kinds(await run(pair))).toEqual(["upload-update"]);
        // The colleague's file stays in the history of that file.
        expect(api.files.get(id)!.current_version).toBe(2);
        expect(onDosya()["report.txt"]).toBe("my afternoon of work");
        await expectQuiet(pair);
    });

    it("a file renamed on dosya, whose old name went to a new one: both come down", async () => {
        const pair = makePair({ syncMode: "two-way" });
        await synced(pair);
        const id = idOf("report.txt");
        const record = loadState(pair.id).files[id];
        api.moveRemoteFile(id, "report-2025.txt");
        const newId = api.addRemoteFile("report.txt", NEW_REPORT);
        const f = api.files.get(newId)!;
        // Left by a run in a push mode, which moves nothing here.
        const state = loadState(pair.id);
        state.files[id] = { ...record, remoteName: "report-2025.txt", remoteUpdatedAt: api.files.get(id)!.updated_at };
        state.files[newId] = { ...record, remoteId: newId, remoteSize: f.size_bytes, remoteUpdatedAt: f.updated_at };
        saveState(state);

        expect((await run(pair)).failures).toEqual([]);
        expect(here()).toEqual({ "k2.txt": "stays too", "keep.txt": "stays", "report-2025.txt": "first draft", "report.txt": NEW_REPORT });
        await expectQuiet(pair);
        expect(onDosya()).toEqual(here());
    });
});

describe("one-way pairs", () => {
    for (const syncMode of ["pull", "pull-safe"] as SyncMode[]) {
        it(`${syncMode}: the copy here is gone: the file comes down again`, async () => {
            const pair = makePair({ syncMode });
            await replacedAndRecordedUnseen(pair);
            rmSync(at("report.txt"));
            expect(kinds(await run(pair))).toEqual(["download-new"]);
            expect(here()["report.txt"]).toBe(NEW_REPORT);
            await expectQuiet(pair);
        });

        it(`${syncMode}: the file on dosya is gone: the copy here is not deleted`, async () => {
            const pair = makePair({ syncMode });
            api.files.delete(await replacedAndRecordedUnseen(pair));
            await expectQuiet(pair, 3);
            expect(here()["report.txt"]).toBe("first draft");
        });
    }

    for (const syncMode of ["push", "push-safe"] as SyncMode[]) {
        it(`${syncMode}: the old copy here never goes over the new file, and the run says that they differ`, async () => {
            const pair = makePair({ syncMode });
            const id = await replacedAndRecordedUnseen(pair);
            for (let i = 0; i < 2; i++) {
                const res = await run(pair);
                expect(res.plan).toEqual([]);
                expect(res.diverged).toEqual([{ remoteId: id, relPath: "report.txt" }]);
                expect(exitCodeForStatuses([cycleStatus(res)])).toBe(EXIT.PARTIAL);
            }
            expect(onDosya()["report.txt"]).toBe(NEW_REPORT);
            // An edit made here is newer, so it goes up as the next version.
            write("report.txt", "my afternoon of work");
            expect(kinds(await run(pair))).toEqual(["upload-update"]);
            expect(onDosya()["report.txt"]).toBe("my afternoon of work");
            await expectQuiet(pair);
        });

        it(`${syncMode}: the copy here is gone: the new file stays on dosya`, async () => {
            const pair = makePair({ syncMode });
            await replacedAndRecordedUnseen(pair);
            rmSync(at("report.txt"));
            await expectQuiet(pair, 3);
            expect(onDosya()["report.txt"]).toBe(NEW_REPORT);
        });

        it(`${syncMode}: the file on dosya is gone: the copy here goes up again`, async () => {
            const pair = makePair({ syncMode });
            api.files.delete(await replacedAndRecordedUnseen(pair));
            expect(kinds(await run(pair))).toEqual(["upload-new"]);
            expect(onDosya()["report.txt"]).toBe("first draft");
            await expectQuiet(pair);
        });
    }
});

describe("a file that was saved while it was being uploaded", () => {
    /** An earlier version recorded the size and time the scan saw, and the size that was sent. */
    async function savedDuringUpload(pair: SyncPair): Promise<string> {
        await synced(pair);
        write("report.txt", "second draft");
        const scanned = statSync(at("report.txt"));
        write("report.txt", "second draft, and saved once more");
        utimesSync(at("report.txt"), new Date(scanned.mtimeMs + 5000), new Date(scanned.mtimeMs + 5000));
        await run(pair);
        const id = idOf("report.txt");
        rewrite(pair, id, { localSize: scanned.size, localMtimeMs: scanned.mtimeMs });
        return id;
    }

    for (const conflictStrategy of STRATEGIES) {
        for (const hashes of [true, false]) {
            it(`${conflictStrategy}, ${hashes ? "with" : "without"} a checksum from the server: no conflicted copy, and at most one upload`, async () => {
                freshServer({ hashes });
                const pair = makePair({ conflictStrategy });
                await savedDuringUpload(pair);
                expect(kinds(await run(pair))).toEqual(["upload-update"]);
                await expectQuiet(pair);
                expect(Object.keys(here())).toEqual(["k2.txt", "keep.txt", "report.txt"]);
                expect(onDosya()).toEqual(here());
            });

            it(`${conflictStrategy}, ${hashes ? "with" : "without"} a checksum from the server: a later edit goes up once`, async () => {
                freshServer({ hashes });
                const pair = makePair({ conflictStrategy });
                await savedDuringUpload(pair);
                write("report.txt", "third draft");
                expect(kinds(await run(pair))).toEqual(["upload-update"]);
                await expectQuiet(pair);
                expect(Object.keys(here())).toEqual(["k2.txt", "keep.txt", "report.txt"]);
                expect(onDosya()["report.txt"]).toBe("third draft");
            });
        }

        it(`${conflictStrategy}: a file that never stops growing is sent once per run, without copies`, async () => {
            const pair = makePair({ conflictStrategy });
            await synced(pair);
            for (let i = 0; i < 4; i++) {
                appendFileSync(at("report.txt"), `line ${i}\n`);
                const res = await run(pair, () => appendFileSync(at("report.txt"), `written during run ${i}\n`));
                expect(kinds(res)).toEqual(["upload-update"]);
                expect(res.failures).toEqual([]);
                const rec = loadState(pair.id).files[idOf("report.txt")];
                expect(rec.localSize).toBe(rec.remoteSize);
            }
            await expectQuiet(pair);
            expect(Object.keys(here())).toEqual(["k2.txt", "keep.txt", "report.txt"]);
        });
    }

    it("deleted here afterwards: it comes back once, and the next deletion counts", async () => {
        const pair = makePair();
        await savedDuringUpload(pair);
        rmSync(at("report.txt"));
        expect(kinds(await run(pair))).toEqual(["download-new"]);
        await expectQuiet(pair);
        rmSync(at("report.txt"));
        expect(kinds(await run(pair))).toEqual(["delete-remote"]);
        await expectQuiet(pair);
        expect(onDosya()["report.txt"]).toBeUndefined();
    });
});
