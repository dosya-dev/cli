/**
 * Sync engine, end to end against a stateful fake of the API:
 * - a server rename never beats an unsynced local edit, even when the
 *   rename's timestamp is newer than the edit;
 * - a single-request upload carries the file's SHA-256, and a file that
 *   changes while it is sent is not reported as synced;
 * - names that fold together on APFS (capital sharp s and "ss") clash;
 * - a small pair whose files are all gone from one side holds its deletions;
 * - a full upload-slot budget is waited out whichever field names the code;
 * - push and pull modes bring a file back in the same run.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, utimesSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { DosyaClient, isUploadSlotLimit, CONCURRENT_UPLOAD_LIMIT } from "../../src/client";
import { ApiError } from "../../src/errors";
import { runCycle, findNameCollisions, describeHeldBack } from "../../src/sync/engine";
import { reconcile, reconcilePlan, type ReconcileInput } from "../../src/sync/reconcile";
import { SyncRemote, SLOT_WAIT_DELAYS, UPLOAD_STREAM_THRESHOLD } from "../../src/sync/remote";
import { foldForMatch, compileExcludes, resetCaseProbeCache } from "../../src/sync/config";
import { foldName } from "../../src/sync/sensitive-path";
import { cycleStatus } from "../../src/sync/outcome";
import { loadState } from "../../src/sync/state";
import type { LocalEntry } from "../../src/sync/scan";
import type { SyncPair, RemoteFile, SyncFileRecord, SyncPairState } from "../../src/sync/types";

interface FakeFile { id: string; name: string; folder_id: string; body: string; updated_at: number; version: number }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const nowSec = () => Math.floor(Date.now() / 1000);

const fake = {
    files: new Map<string, FakeFile>(),
    pending: new Map<string, string>(),
    nextId: 1,
    deleted: [] as string[],
    /** X-Dosya-Sha256 of every single-request upload, by file id. */
    putHash: new Map<string, string | null>(),
    /** Refuse a body that does not match its declared SHA-256, as the server does. */
    checkHash: true,
    /** Answer every single-request upload with the server's hash_mismatch refusal. */
    forceMismatch: false,
    /** Called with the file id once a single-request upload's body has arrived. */
    onPut: null as ((id: string) => void) | null,
    /** upload/init refusals still to give, and the field that names the code. */
    slotRefusals: 0,
    slotShape: "error_code" as "error_code" | "code" | "prose",
    inits: 0,
    initNames: new Map<string, string>(),
};

function addFile(name: string, body: string, updatedAt = nowSec() - 3600): string {
    const id = `f${fake.nextId++}`;
    fake.files.set(id, { id, name, folder_id: "fld_root", body, updated_at: updatedAt, version: 1 });
    return id;
}
const byName = (name: string) => [...fake.files.values()].filter(f => f.name === name);

let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const p = url.pathname;
            if (p === "/api/sync/snapshot") {
                const files = [...fake.files.values()].map(f => ({
                    id: f.id, name: f.name, size_bytes: Buffer.byteLength(f.body), mime_type: null, folder_id: f.folder_id,
                    updated_at: f.updated_at, current_version: f.version,
                    ...(url.searchParams.get("hashes") === "1" ? { content_hash: sha(f.body) } : {}),
                }));
                return Response.json({ ok: true, files, folders: [], nextCursor: null, hasMore: false });
            }
            if (p === "/api/workspaces/ws_t") return Response.json({ ok: true, workspace: { default_region: "eu" } });
            if (p === "/api/workspaces/ws_t/upload-limits") return Response.json({ ok: true, max_concurrent_uploads: 5 });
            if (p === "/api/sync/manifest") {
                const body = await req.json() as { files: { relPath: string; name: string; size: number; folder_id: string | null }[] };
                const uploads = body.files.map(f => {
                    const fileId = `f${fake.nextId++}`;
                    return { relPath: f.relPath, fileId, r2Key: `k/${fileId}`, name: f.name, url: `${base}/put/${fileId}`, size: f.size, folderId: f.folder_id, contentType: "text/plain", ext: ".txt" };
                });
                return Response.json({ ok: true, uploads, skipped: 0, refused: [] });
            }
            if (p.startsWith("/put/")) {
                fake.pending.set(p.slice(5), await req.text());
                return new Response(null, { status: 200 });
            }
            if (p === "/api/sync/commit") {
                const body = await req.json() as { files: { file_id: string; name: string; folder_id: string | null }[] };
                const at = nowSec() - 60;
                for (const f of body.files) {
                    fake.files.set(f.file_id, { id: f.file_id, name: f.name, folder_id: f.folder_id ?? "fld_root", body: fake.pending.get(f.file_id) ?? "", updated_at: at, version: 1 });
                }
                return Response.json({ ok: true, committed: body.files.length, refused: [], committed_at: at });
            }
            if (p === "/api/upload/init") {
                fake.inits++;
                if (fake.slotRefusals > 0) {
                    fake.slotRefusals--;
                    const error = "You have 5 uploads in progress. Wait for them to finish before starting more.";
                    const body = fake.slotShape === "error_code" ? { ok: false, error, error_code: CONCURRENT_UPLOAD_LIMIT }
                        : fake.slotShape === "code" ? { ok: false, error: "Upload slots are full", code: CONCURRENT_UPLOAD_LIMIT }
                        : { ok: false, error };
                    return Response.json(body, { status: 400 });
                }
                const body = await req.json() as { file_id?: string; file_name: string };
                const id = body.file_id ?? `f${fake.nextId++}`;
                fake.initNames.set(id, body.file_name);
                return Response.json({ ok: true, session_id: `s_${id}`, upload_url: `/api/upload/s_${id}`, resumable: null });
            }
            if (p.startsWith("/api/upload/s_")) {
                const id = p.slice("/api/upload/s_".length);
                const text = await req.text();
                const declared = req.headers.get("x-dosya-sha256");
                fake.putHash.set(id, declared);
                fake.onPut?.(id);
                if (fake.forceMismatch || (fake.checkHash && declared && declared !== sha(text))) {
                    return Response.json({ ok: false, error: "hash_mismatch", expected: declared, received: sha(text) }, { status: 400 });
                }
                let f = fake.files.get(id);
                if (!f) {
                    // A new file: the session created it.
                    f = { id, name: (fake.initNames.get(id) ?? id), folder_id: "fld_root", body: "", updated_at: 0, version: 0 };
                    fake.files.set(id, f);
                }
                f.body = text; f.version++; f.updated_at = nowSec() - 30;
                return Response.json({ ok: true, file: { id, version: f.version, created_at: f.updated_at, size_bytes: Buffer.byteLength(text) } });
            }
            if (p === "/api/sync/download-manifest") {
                const body = await req.json() as { file_ids: string[] };
                return Response.json({ ok: true, downloads: body.file_ids.map(id => ({ fileId: id, url: `${base}/content/${id}`, name: id, size: Buffer.byteLength(fake.files.get(id)?.body ?? "") })) });
            }
            if (p.startsWith("/content/")) return new Response(fake.files.get(p.slice(9))?.body ?? "");
            if (req.method === "DELETE" && p.startsWith("/api/files/")) {
                const id = p.slice("/api/files/".length);
                fake.deleted.push(id);
                fake.files.delete(id);
                return Response.json({ ok: true });
            }
            return new Response("not found", { status: 404 });
        },
    });
    base = `http://localhost:${server.port}`;
});

afterAll(() => server.stop(true));

let root: string;
let cfgHome: string;
let pair: SyncPair;
let client: DosyaClient;

beforeEach(() => {
    cfgHome = mkdtempSync(join(tmpdir(), "dosya-rpg-cfg-"));
    process.env.XDG_CONFIG_HOME = cfgHome;
    root = mkdtempSync(join(tmpdir(), "dosya-rpg-root-"));
    pair = {
        id: "prpg", local: root, remoteWorkspaceId: "ws_t", remoteFolderId: "fld_root",
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
    };
    client = new DosyaClient(base, "dos_test");
    Object.assign(fake, {
        files: new Map(), pending: new Map(), nextId: 1, deleted: [], putHash: new Map(),
        checkHash: true, forceMismatch: false, onPut: null, slotRefusals: 0, slotShape: "error_code", inits: 0, initNames: new Map(),
    });
    resetCaseProbeCache();
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(cfgHome, { recursive: true, force: true });
});

const local = (rel: string) => readFileSync(join(root, rel), "utf8");
/** Set a local file's mtime (seconds since the epoch). */
const touchAt = (rel: string, sec: number) => utimesSync(join(root, rel), new Date(sec * 1000), new Date(sec * 1000));

// ── Pure planner helpers ──

function rec(over: Partial<SyncFileRecord> = {}): SyncFileRecord {
    return {
        remoteId: "r1", remoteName: "a.txt", remoteFolderId: null, remoteSize: 3, remoteUpdatedAt: 100, remoteVersion: 1,
        localPath: "a.txt", localSize: 3, localMtimeMs: 100_000, syncedAt: 100, ...over,
    };
}
const remoteFile = (over: Partial<RemoteFile> = {}): RemoteFile =>
    ({ id: "r1", name: "a.txt", folderId: null, size: 3, updatedAt: 100, version: 1, relPath: "a.txt", ...over });
const entry = (over: Partial<LocalEntry> = {}): LocalEntry => ({ size: 3, mtimeMs: 100_000, isDir: false, ...over });
const stateOf = (files: Record<string, SyncFileRecord>): SyncPairState => ({ pairId: "p", lastFullSyncAt: 0, files, folders: {}, permanentFailures: {} });
const plan = (over: Partial<ReconcileInput>) => reconcilePlan({
    local: new Map(), remote: new Map(), state: stateOf({}), mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false, ...over,
});

describe("a server rename never discards an unsynced local edit", () => {
    it("plans the upload and the move when the rename is newer than the edit (last-write-wins)", () => {
        const acts = reconcile({
            local: new Map([["a.txt", entry({ size: 7, mtimeMs: 150_000 })]]),
            // Renamed at t=900 s: far newer than the local edit at t=150 s. Same version, same size.
            remote: new Map([["r1", remoteFile({ name: "b.txt", relPath: "b.txt", updatedAt: 900 })]]),
            state: stateOf({ r1: rec() }),
            mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false,
        });
        expect(acts).toEqual([
            { kind: "upload-update", relPath: "b.txt", localPath: "a.txt", folderId: null, remoteId: "r1" },
            { kind: "move-local", fromPath: "a.txt", toPath: "b.txt", remoteId: "r1" },
        ]);
    });

    it("a bare updated_at change in place (restore, sync flag) does not beat a local edit either", () => {
        const acts = reconcile({
            local: new Map([["a.txt", entry({ size: 7, mtimeMs: 150_000 })]]),
            remote: new Map([["r1", remoteFile({ updatedAt: 900 })]]),
            state: stateOf({ r1: rec() }),
            mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false,
        });
        expect(acts).toEqual([{ kind: "upload-update", relPath: "a.txt", localPath: "a.txt", folderId: null, remoteId: "r1" }]);
    });

    it("still treats a new server version as a change, renamed or not", () => {
        const renamed = reconcile({
            local: new Map([["a.txt", entry()]]),
            remote: new Map([["r1", remoteFile({ name: "b.txt", relPath: "b.txt", updatedAt: 900, version: 2 })]]),
            state: stateOf({ r1: rec() }),
            mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false,
        });
        expect(renamed.map(a => a.kind)).toEqual(["download-update", "move-local"]);
        const inPlace = reconcile({
            local: new Map([["a.txt", entry()]]),
            remote: new Map([["r1", remoteFile({ updatedAt: 900, version: 2 })]]),
            state: stateOf({ r1: rec() }),
            mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false,
        });
        expect(inPlace.map(a => a.kind)).toEqual(["download-update"]);
    });

    it("end to end: the edit is uploaded to the renamed file and kept locally under the new name", async () => {
        writeFileSync(join(root, "report.txt"), "v1");
        touchAt("report.txt", nowSec() - 7200);
        await runCycle(client, pair, false);
        const id = byName("report.txt")[0].id;

        writeFileSync(join(root, "report.txt"), "local edit");
        touchAt("report.txt", nowSec() - 600);
        // Renamed on the server after the edit, content untouched.
        const f = fake.files.get(id)!;
        f.name = "report-final.txt"; f.updated_at = nowSec();

        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(r.conflicts).toBe(0);
        expect(fake.files.get(id)!.body).toBe("local edit");
        expect(local("report-final.txt")).toBe("local edit");
        expect(existsSync(join(root, "report.txt"))).toBe(false);
        expect(fake.files.size).toBe(1);
        expect((await runCycle(client, pair, true)).plan).toEqual([]);
    });
});

describe("single-request sync uploads", () => {
    it("send the file's SHA-256, as `dosya upload` does", async () => {
        writeFileSync(join(root, "a.txt"), "v1");
        touchAt("a.txt", nowSec() - 7200);
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        writeFileSync(join(root, "a.txt"), "second version");

        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(fake.putHash.get(id)).toBe(sha("second version"));
        expect(fake.files.get(id)!.body).toBe("second version");
    });

    it("a body the server refuses as not matching the checksum is a changed-during-upload failure", async () => {
        writeFileSync(join(root, "a.txt"), "v1");
        touchAt("a.txt", nowSec() - 7200);
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        writeFileSync(join(root, "a.txt"), "AAAAAAAA");
        fake.forceMismatch = true; // what the server answers when the bytes changed after the digest

        const r = await runCycle(client, pair, false);
        expect(r.failures).toHaveLength(1);
        expect(r.failures[0].error).toContain("changed while it was being uploaded");
        expect(fake.files.get(id)!.body).toBe("v1");
        // Nothing was stored, so the edit is still pending and goes up next time.
        fake.forceMismatch = false;
        await runCycle(client, pair, false);
        expect(fake.files.get(id)!.body).toBe("AAAAAAAA");
    });

    it("a file rewritten (same length) while it is sent is not reported as synced; the next run uploads it as it is", async () => {
        writeFileSync(join(root, "a.txt"), "v1");
        touchAt("a.txt", nowSec() - 7200);
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        writeFileSync(join(root, "a.txt"), "AAAAAAAA");
        // A server that does not check the digest stores whatever arrived;
        // the local file is rewritten before the answer comes back.
        fake.checkHash = false;
        fake.onPut = () => { writeFileSync(join(root, "a.txt"), "BBBBBBBB"); fake.onPut = null; };
        pair.conflictStrategy = "keep-both"; // our own upload must not come back as a conflict

        const r1 = await runCycle(client, pair, false);
        expect(r1.failures).toHaveLength(1);
        expect(r1.failures[0].error).toContain("changed while it was being uploaded");
        expect(cycleStatus(r1)).not.toBe("ok");

        const r2 = await runCycle(client, pair, false);
        expect(r2.failures).toEqual([]);
        expect(r2.conflicts).toBe(0);
        expect(fake.files.get(id)!.body).toBe("BBBBBBBB");
        expect(readdirSync(root).sort()).toEqual(["a.txt"]);
        expect((await runCycle(client, pair, true)).plan).toEqual([]);
    });

    it("a new file rewritten while it is sent stays tracked: the next run sends a version, not a twin", async () => {
        pair.conflictStrategy = "keep-both"; // a twin would show up as a conflicted copy
        const size = UPLOAD_STREAM_THRESHOLD + 1024; // large new files take the single-request path
        writeFileSync(join(root, "big.bin"), Buffer.alloc(size, 0x41));
        fake.checkHash = false;
        fake.onPut = () => { writeFileSync(join(root, "big.bin"), Buffer.alloc(size, 0x42)); fake.onPut = null; };

        const r1 = await runCycle(client, pair, false);
        expect(r1.failures).toHaveLength(1);
        expect(r1.failures[0].error).toContain("changed while it was being uploaded");
        expect(byName("big.bin")).toHaveLength(1);
        const id = byName("big.bin")[0].id;

        const r2 = await runCycle(client, pair, false);
        expect(r2.failures).toEqual([]);
        expect(r2.conflicts).toBe(0);
        expect(byName("big.bin")).toHaveLength(1);
        expect(fake.files.get(id)!.version).toBe(2);
        expect(fake.files.get(id)!.body).toBe(Buffer.alloc(size, 0x42).toString());
        expect(readdirSync(root)).toEqual(["big.bin"]);
    });
});

describe("names that fold together on a case-insensitive disk", () => {
    it("capital sharp s folds to ss in both fold functions", () => {
        expect(foldForMatch("maẞ.txt", true)).toBe(foldForMatch("mass.txt", true));
        expect(foldForMatch("maẞ.txt", true)).toBe(foldName("maẞ.txt"));
        expect(foldForMatch("maẞ.txt", true)).toBe(foldForMatch("maß.txt", true));
        expect(foldForMatch("maẞ.txt", false)).not.toBe(foldForMatch("mass.txt", false));
    });

    it("are reported as a clash, so neither is written over the other", () => {
        const remote = new Map<string, RemoteFile>();
        for (const [id, relPath] of [["1", "maẞ.txt"], ["2", "mass.txt"], ["3", "other.txt"]]) {
            remote.set(id, { id, name: relPath, folderId: null, size: 1, updatedAt: 1, version: 1, relPath });
        }
        expect([...findNameCollisions(remote, true).ids].sort()).toEqual(["1", "2"]);
    });

    it("an exclude written with capital sharp s catches the ss spelling", () => {
        const isExcluded = compileExcludes(["STRAẞE"], true, "darwin");
        expect(isExcluded("strasse")).toBe(true);
        expect(isExcluded("docs/Straße/x.txt")).toBe(true);
    });
});

describe("a small pair whose files are all gone from one side", () => {
    function synced(n: number): Record<string, SyncFileRecord> {
        const files: Record<string, SyncFileRecord> = {};
        for (let i = 0; i < n; i++) files[`r${i}`] = rec({ remoteId: `r${i}`, remoteName: `f${i}`, localPath: `f${i}` });
        return files;
    }
    const remoteAll = (n: number) => new Map(Array.from({ length: n }, (_, i) => [`r${i}`, remoteFile({ id: `r${i}`, name: `f${i}`, relPath: `f${i}` })] as const));
    const localAll = (n: number) => new Map(Array.from({ length: n }, (_, i) => [`f${i}`, entry()] as const));

    it("an emptied local root holds the deletions on the server", () => {
        const p = plan({ remote: remoteAll(3), state: stateOf(synced(3)) });
        expect(p.holdReason).toBe("mass-delete");
        expect(p.heldBack).toHaveLength(3);
        expect(p.actions).toEqual([]);
    });

    it("a server side that lost every file holds the local deletions", () => {
        const p = plan({ local: localAll(3), state: stateOf(synced(3)) });
        expect(p.holdReason).toBe("mass-delete");
        expect(p.heldBack.map(a => a.kind)).toEqual(["delete-local", "delete-local", "delete-local"]);
    });

    it("--allow-deletes lifts it", () => {
        const p = plan({ remote: remoteAll(3), state: stateOf(synced(3)), allowMassDelete: true });
        expect(p.holdReason).toBeNull();
        expect(p.actions.map(a => a.kind)).toEqual(["delete-remote", "delete-remote", "delete-remote"]);
    });

    it("deleting some of the files, or the only tracked file, is applied as before", () => {
        const local2 = new Map([["f0", entry()], ["f1", entry()]]);
        const some = plan({ local: local2, remote: remoteAll(3), state: stateOf(synced(3)) });
        expect(some.holdReason).toBeNull();
        expect(some.actions).toEqual([{ kind: "delete-remote", remoteId: "r2", relPath: "f2" }]);
        const only = plan({ remote: remoteAll(1), state: stateOf(synced(1)) });
        expect(only.holdReason).toBeNull();
        expect(only.actions.map(a => a.kind)).toEqual(["delete-remote"]);
    });

    it("end to end: nothing is deleted on the server and the run says why", async () => {
        for (const n of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(root, n), n);
        await runCycle(client, pair, false);
        for (const n of ["a.txt", "b.txt", "c.txt"]) rmSync(join(root, n));

        const r = await runCycle(client, pair, false);
        expect(r.heldBack.count).toBe(3);
        expect(describeHeldBack(r.heldBack, "0123456789ab")).toContain("every tracked file is gone from one side");
        expect(fake.deleted).toEqual([]);
        expect(Object.keys(loadState(pair.id).files)).toHaveLength(3);
    });
});

describe("waiting for a free upload slot in sync", () => {
    const saved = [...SLOT_WAIT_DELAYS];
    beforeEach(() => SLOT_WAIT_DELAYS.splice(0, SLOT_WAIT_DELAYS.length, ...saved.map(() => 5)));
    afterEach(() => SLOT_WAIT_DELAYS.splice(0, SLOT_WAIT_DELAYS.length, ...saved));

    for (const shape of ["error_code", "code", "prose"] as const) {
        it(`waits when the refusal names the code in ${shape === "prose" ? "the message only" : `\`${shape}\``}`, async () => {
            const id = addFile("a.txt", "v1");
            writeFileSync(join(root, "a.txt"), "v2");
            fake.slotRefusals = 2;
            fake.slotShape = shape;
            const remote = new SyncRemote(client, "ws_t");
            const up = await remote.uploadVersion(join(root, "a.txt"), "a.txt", 2, "text/plain", id, null);
            expect(up.version).toBe(2);
            expect(fake.inits).toBe(3);
        });
    }

    it("one detector for both commands", async () => {
        expect(isUploadSlotLimit(new ApiError("x", 400, CONCURRENT_UPLOAD_LIMIT))).toBe(true);
        expect(isUploadSlotLimit(new ApiError("x", 400, "blocked_extension"))).toBe(false);
        expect(isUploadSlotLimit(new Error("You have 5 uploads in progress"))).toBe(false);
        // `dosya upload` reaches it through client.post; a body with only `code`.
        fake.slotRefusals = 1;
        fake.slotShape = "code";
        const err = await client.post("/api/upload/init", {}).catch((e: unknown) => e);
        expect(isUploadSlotLimit(err)).toBe(true);
    });
});

describe("push and pull modes bring a file back in the same run", () => {
    it("pull: a file deleted locally is downloaded again on the first run", async () => {
        writeFileSync(join(root, "a.txt"), "a");
        writeFileSync(join(root, "b.txt"), "b");
        await runCycle(client, pair, false);
        pair.syncMode = "pull";
        rmSync(join(root, "a.txt"));
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(local("a.txt")).toBe("a");
        expect((await runCycle(client, pair, true)).plan).toEqual([]);
    });

    it("pull-safe: the same, and nothing is deleted on the server", async () => {
        writeFileSync(join(root, "a.txt"), "a");
        await runCycle(client, pair, false);
        pair.syncMode = "pull-safe";
        rmSync(join(root, "a.txt"));
        await runCycle(client, pair, false);
        expect(local("a.txt")).toBe("a");
        expect(fake.deleted).toEqual([]);
    });

    it("push: a file deleted on the server is uploaded again on the first run", async () => {
        writeFileSync(join(root, "a.txt"), "a");
        writeFileSync(join(root, "b.txt"), "b");
        await runCycle(client, pair, false);
        pair.syncMode = "push";
        fake.files.delete(byName("a.txt")[0].id);
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(byName("a.txt")).toHaveLength(1);
        expect(byName("a.txt")[0].body).toBe("a");
        expect((await runCycle(client, pair, true)).plan).toEqual([]);
    });

    it("push: a truncated listing does not re-upload what it left out", () => {
        const p = plan({
            local: new Map([["a.txt", entry()]]), state: stateOf({ r1: rec() }), mode: "push", remoteIncomplete: true,
        });
        expect(p.actions).toEqual([]);
    });

    it("pull: an unreadable local folder does not re-download what it hid", () => {
        const p = plan({
            remote: new Map([["r1", remoteFile()]]), state: stateOf({ r1: rec() }), mode: "pull", localIncomplete: true,
        });
        expect(p.actions).toEqual([]);
    });
});

describe("push re-upload of a server-deleted file", () => {
    it("is not planned when another server file now holds the path", () => {
        const p = plan({
            local: new Map([["a.txt", entry()]]),
            remote: new Map([["r2", remoteFile({ id: "r2" })]]),
            state: stateOf({ r1: rec() }), mode: "push",
        });
        expect(p.actions.filter(a => a.kind === "upload-new")).toEqual([]);
    });
});
