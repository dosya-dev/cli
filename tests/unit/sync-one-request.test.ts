/**
 * Sync sends a changed file of up to 8 MB in one request instead of init and a
 * PUT, and still promises what it did: the file is recorded as synced only when
 * the server has these bytes, a missing permission is remembered, a full slot
 * budget is waited out, and a file that is no longer the one the engine checked
 * is not read. The rules of the request itself are in one-request-upload.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn, type Mock } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, chmodSync, utimesSync, mkdirSync, renameSync, symlinkSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { DosyaClient, ApiError, AuthError, CONCURRENT_UPLOAD_LIMIT } from "../../src/client";
import { FileChangedDuringUploadError, makeSidecar, saveUploadSession, type ResumableInfo } from "../../src/multipart";
import { SyncRemote, ChangedAfterUploadError, SLOT_WAIT_DELAYS } from "../../src/sync/remote";
import { isPermanentSyncError } from "../../src/sync/permanent";
import { pinUploadSources } from "../../src/sync/executor";
import { unpinSource, SourceMovedError } from "../../src/pinned-source";
import { onceRead } from "../helpers/once-read";
import { UploadApi, refuse, stillRunning, loseAnswer } from "../helpers/upload-api";

const LIMIT = 8 * 1024 * 1024;
const ONE = "PUT /api/upload/file";
const sha = (b: string) => createHash("sha256").update(b).digest("hex");

const api = new UploadApi();
let dir: string;
let sleep: Mock<typeof Bun.sleep>;
let waits: number[];

beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => {
    api.reset();
    api.files.set("file_x", { id: "file_x", name: "a.txt", folderId: "fld_x", versions: [Buffer.from("old")] });
    dir = mkdtempSync(join(tmpdir(), "dosya-sync-one-"));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    waits = [];
    sleep = spyOn(Bun, "sleep").mockImplementation(async (ms) => { waits.push(ms as number); });
});
afterEach(() => {
    sleep.mockRestore();
    rmSync(dir, { recursive: true, force: true });
});

function write(body: string | Uint8Array): string {
    const p = join(dir, "a.txt");
    writeFileSync(p, body);
    return p;
}

/** Upload the file as the next version of file_x. `size` is what the engine found when it looked at it. */
const change = (p: string, size = statSync(p).size) =>
    new SyncRemote(new DosyaClient(api.url, "dos_test"), "ws_t").uploadVersion(p, "a.txt", size, "text/plain", "file_x", "fld_x");
const failure = (p: string, size?: number): Promise<Error> => change(p, size).then(() => { throw new Error("the upload succeeded"); }, e => e);
const versions = () => api.files.get("file_x")!.versions.map(String);
const keys = () => new Set(api.door.map(a => a.headers["x-dosya-idempotency-key"]));

describe("a changed file in sync", () => {
    it("goes up in one request, as the next version, marked as sync", async () => {
        const r = await change(write("new"));

        expect(api.sent).toEqual([ONE]);
        const [put] = api.door;
        expect(put.query).toEqual({ workspace_id: "ws_t", file_name: "a.txt", folder_id: "fld_x", file_id: "file_x" });
        expect(put.headers).toMatchObject({ "x-dosya-sync": "1", "x-dosya-sha256": sha("new"), "content-type": "text/plain", "content-length": "3" });
        // What the state is built from.
        expect(r).toEqual({ fileId: "file_x", version: 2, updatedAt: 1_700_000_002, size: 3 });
        expect(versions()).toEqual(["old", "new"]);
        expect(readdirSync(dir).filter(n => n !== "config")).toEqual(["a.txt"]);
    });

    it("asks init first when it is larger than 8 MB", async () => {
        await change(write(new Uint8Array(LIMIT)));
        await change(write(new Uint8Array(LIMIT + 1)));
        expect(api.sent).toEqual([ONE, "POST /api/upload/init", "PUT /api/upload/upl_ws_t_1"]);
    }, 30_000);

    it("is stored once when the first answer is lost and the first try is still running", async () => {
        api.steps = [loseAnswer, stillRunning("3")];
        const r = await change(write("new"));
        expect(r.version).toBe(2);
        expect(versions()).toEqual(["old", "new"]);
        expect(api.sent).toEqual([ONE, ONE, ONE]);
        expect(keys().size).toBe(1);
        expect(waits).toEqual([1000, 3000]);
    });

    it("goes up in two steps on an older server", async () => {
        api.older = true;
        const r = await change(write("new"));
        expect(api.sent).toEqual([ONE, "POST /api/upload/init", "PUT /api/upload/upl_ws_t_1"]);
        expect(r).toMatchObject({ fileId: "file_x", version: 2 });
        expect(versions()).toEqual(["old", "new"]);
    });

    it("goes on where an interrupted upload stopped, when there is one", async () => {
        const p = write("hello");
        const s = api.openSession({ name: "a.txt", folderId: "fld_x", fileId: "file_x", size: 5 }, 3, { 1: Buffer.from("hel") });
        saveUploadSession(p, makeSidecar(p, s.id, 5, s.resumable as unknown as ResumableInfo, { workspace_id: "ws_t", folder_id: "fld_x", file_id: "file_x", file_name: "a.txt" }));
        await change(p);
        expect(api.sent).toEqual([`GET /api/upload/${s.id}/status`, `PUT /api/upload/${s.id}/part/2`, `POST /api/upload/${s.id}/complete`]);
        expect(versions()).toEqual(["old", "hello"]);
    });
});

describe("a changed file the server does not take", () => {
    it("waits for a free upload slot, then fails with the server's code", async () => {
        const full = { error: "You have 5 uploads in progress. Wait for them to finish before starting more.", error_code: CONCURRENT_UPLOAD_LIMIT };
        const p = write("new");
        api.steps = [refuse(400, full), refuse(400, full)];
        await change(p);
        expect(waits).toEqual(SLOT_WAIT_DELAYS.slice(0, 2));
        expect(keys().size).toBe(1);

        waits = [];
        api.steps = Array.from({ length: 20 }, () => refuse(400, full));
        expect(await failure(p)).toMatchObject({ code: CONCURRENT_UPLOAD_LIMIT, status: 400 });
        expect(waits).toEqual(SLOT_WAIT_DELAYS);
    });

    it("a missing permission is remembered, any other refusal is tried again next run", async () => {
        const p = write("new");
        api.steps = [
            refuse(403, { error: "You cannot change files here" }),
            refuse(404, { error: "File not found for versioning" }),
            refuse(409, { error: "version_conflict" }),
        ];
        const forbidden = await failure(p);
        expect(forbidden).toBeInstanceOf(AuthError);
        expect(isPermanentSyncError(forbidden)).toBe(true);
        for (const message of ["File not found for versioning", "version_conflict"]) {
            const err = await failure(p);
            expect(err).toBeInstanceOf(ApiError);
            expect(err.message).toBe(message);
            expect(isPermanentSyncError(err)).toBe(false);
        }
        expect(api.sent).toEqual([ONE, ONE, ONE]);
    });

    it("an answer that names no file is not a synced file", async () => {
        api.steps = [() => ({ status: 200, body: "<html>", headers: { "Content-Type": "text/html" } })];
        expect(await failure(write("new"))).toMatchObject({ message: "Unexpected response (HTTP 200).", status: 200 });
    });
});

describe("a file that changes while sync sends it", () => {
    it("is not synced, but the copy that was stored is kept for the state", async () => {
        const p = write("new");
        const { mtime } = statSync(p);
        api.onBytes = () => { writeFileSync(p, "NEW"); utimesSync(p, mtime, mtime); };
        const err = await failure(p);
        expect(err).toBeInstanceOf(ChangedAfterUploadError);
        expect((err as ChangedAfterUploadError).result).toEqual({ fileId: "file_x", version: 2, updatedAt: 1_700_000_002, size: 3 });
        expect(api.sent).toEqual([ONE]);
    });

    it("is synced when only its change time moved: the bytes are the same", async () => {
        const p = write("new");
        api.onBytes = () => { chmodSync(p, 0o600); chmodSync(p, 0o644); };
        expect(await change(p)).toMatchObject({ version: 2 });
    });

    it("is refused by the checksum, and nothing was stored", async () => {
        api.steps = [refuse(400, { error: "hash_mismatch" })];
        const err = await failure(write("new"));
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(err).not.toBeInstanceOf(ChangedAfterUploadError);
        expect(err.message).toContain("no longer matches the checksum taken before sending");
        expect(api.sent).toEqual([ONE]);
    });

    it("is not even read when it is not as large any more as the engine found it", async () => {
        let reads = 0;
        const read = onceRead(() => { reads++; });
        try {
            const err = await failure(write("new and longer"), 3);
            expect(err).toBeInstanceOf(FileChangedDuringUploadError);
            expect(err.message).toContain("it is 14 bytes, the upload was opened for 3");
            expect(reads).toBe(0);
            expect(api.sent).toEqual([]);
        } finally {
            read.mockRestore();
        }
    });

    it("is not sent when it was saved while sync read it", async () => {
        const p = write("new");
        const read = onceRead(() => writeFileSync(p, "NEW"));
        try {
            const err = await failure(p);
            expect(err).toBeInstanceOf(FileChangedDuringUploadError);
            expect(err).not.toBeInstanceOf(ChangedAfterUploadError);
            expect(api.sent).toEqual([]);
        } finally {
            read.mockRestore();
        }
    });

    it("is sent when only its change time moved while sync read it", async () => {
        const p = write("new");
        const read = onceRead(() => chmodSync(p, 0o600));
        try {
            expect(await change(p)).toMatchObject({ version: 2 });
            expect(api.sent).toEqual([ONE]);
        } finally {
            read.mockRestore();
        }
    });

    it("is read as the file that was checked, not by its name again", async () => {
        const p = write("new");
        const pinned = pinUploadSources(dir, [{ kind: "upload-update", relPath: "a.txt", localPath: "a.txt", folderId: "fld_x", remoteId: "file_x" }]);
        // Whoever opens it by its name now gets another file, which is gone again right after.
        const read = onceRead(() => new TextEncoder().encode("key").buffer as ArrayBuffer);
        try {
            await change(p);
            expect(versions()).toEqual(["old", "new"]);
        } finally {
            read.mockRestore();
            for (const s of pinned) unpinSource(s);
        }
    });

    it("is not read any more once a folder in its path is another one", async () => {
        const root = join(dir, "root");
        mkdirSync(join(root, "sub"), { recursive: true });
        mkdirSync(join(dir, "private"));
        writeFileSync(join(root, "sub", "a.txt"), "new");
        writeFileSync(join(dir, "private", "a.txt"), "key");
        const p = join(root, "sub", "a.txt");
        const pinned = pinUploadSources(root, [{ kind: "upload-update", relPath: "sub/a.txt", localPath: "sub/a.txt", folderId: "fld_x", remoteId: "file_x" }]);
        try {
            renameSync(join(root, "sub"), join(root, "sub.old"));
            symlinkSync(join(dir, "private"), join(root, "sub"));
            expect(await failure(p)).toBeInstanceOf(SourceMovedError);
            expect(api.sent).toEqual([]);
        } finally {
            for (const s of pinned) unpinSource(s);
        }
    });
});
