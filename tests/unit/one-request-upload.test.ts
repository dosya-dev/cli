/**
 * `dosya upload` sends a file of up to 8 MB in one request
 * (PUT /api/upload/file) instead of init and a PUT:
 * - a repeat of one upload carries the same key, so an answer lost on the way
 *   back never stores the file twice;
 * - a refusal is as final as init's was, with the same words and exit code;
 * - a server without that request still gets the file in two steps;
 * - a file that changes while it is sent is still a failure.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setSystemTime, spyOn, type Mock } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, statSync, utimesSync, mkdirSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { uploadSingleFile } from "../../src/commands/upload";
import { DosyaClient, ApiError, AuthError, MaintenanceError, CONCURRENT_UPLOAD_LIMIT } from "../../src/client";
import { FileChangedDuringUploadError, makeSidecar, saveUploadSession, type ResumableInfo } from "../../src/multipart";
import { FileChangedAfterSendError } from "../../src/upload-guard";
import { BatchProgress, type FileProgress } from "../../src/progress";
import { runCli } from "../helpers";
import { onceRead } from "../helpers/once-read";
import { UploadApi, refuse, stillRunning, loseAnswer, breakConnection, type Step } from "../helpers/upload-api";

const MB = 1024 * 1024;
const LIMIT = 8 * MB;
/** Time for a test that starts the command, on a busy machine too. */
const SPAWNS = 60_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const ONE = "PUT /api/upload/file";
const INIT = "POST /api/upload/init";
/** What the command asks before it uploads. */
const LIMITS = "/api/workspaces/ws_t/upload-limits";

const api = new UploadApi();
let dir: string;
let client: DosyaClient;
let sleep: Mock<typeof Bun.sleep>;
/** Every wait of the code under test, in milliseconds. Nothing really waits. */
let waits: number[];

beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => {
    api.reset();
    dir = mkdtempSync(join(tmpdir(), "dosya-one-"));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    client = new DosyaClient(api.url, "dos_test");
    waits = [];
    sleep = spyOn(Bun, "sleep").mockImplementation(async (ms) => { waits.push(ms as number); });
});
afterEach(() => {
    sleep.mockRestore();
    rmSync(dir, { recursive: true, force: true });
});

function write(name: string, body: string | Uint8Array): string {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
}

interface To { folder?: string; versionOf?: string; progress?: () => FileProgress }
const upload = async (path: string, to: To = {}) =>
    (await uploadSingleFile(client, path, "ws_t", to.folder ?? null, to.progress ?? null, 3, to.versionOf)).file;
const failure = (path: string, to?: To): Promise<unknown> => upload(path, to).then(() => { throw new Error("the upload succeeded"); }, e => e);
const keys = () => api.door.map(a => a.headers["x-dosya-idempotency-key"]!);

describe("a file of up to 8 MB goes up in one request", () => {
    it("with its address, its length, its checksum and a key of its own", async () => {
        const file = await upload(write("a.txt", "hello"));

        expect(api.sent).toEqual([ONE]);
        const [put] = api.door;
        // What is not known is left out: "null" would be read as an id.
        expect(put.query).toEqual({ workspace_id: "ws_t", file_name: "a.txt" });
        expect(put.body.toString()).toBe("hello");
        expect(put.headers).toMatchObject({
            "content-length": "5",
            "content-type": "application/octet-stream",
            "x-dosya-sha256": sha("hello"),
            authorization: "Bearer dos_test",
            "x-dosya-client": "cli",
        });
        expect(put.headers["transfer-encoding"]).toBeUndefined();
        expect(keys()[0]).toMatch(UUID_V4);
        expect(file).toMatchObject({ id: "file_1", name: "a.txt", size_bytes: 5, version: 1 });
    });

    it("into its folder, and as a new version of a file", async () => {
        const first = await upload(write("a.txt", "one"), { folder: "fld_x" });
        const second = await upload(write("b.txt", "two"), { folder: "fld_x", versionOf: first.id });

        expect(api.door.map(a => a.query)).toEqual([
            { workspace_id: "ws_t", file_name: "a.txt", folder_id: "fld_x" },
            { workspace_id: "ws_t", file_name: "b.txt", folder_id: "fld_x", file_id: first.id },
        ]);
        expect(second).toMatchObject({ id: first.id, version: 2 });
        // Another file, another key: a shared one would be answered with the first file.
        expect(new Set(keys()).size).toBe(2);
    });

    for (const [size, want] of [[0, [ONE]], [LIMIT, [ONE]], [LIMIT + 1, [INIT, "PUT /api/upload/upl_ws_t_1"]]] as const) {
        it(`${size} bytes: ${want.length === 1 ? "one request" : "init is asked first, before the bytes"}`, async () => {
            const bytes = new Uint8Array(size).fill(7);
            const file = await upload(write("s.bin", bytes));

            expect(api.sent).toEqual([...want]);
            expect(file.size_bytes).toBe(size);
            const sent = api.asked.at(-1)!;
            expect(sent.headers["content-length"]).toBe(String(size));
            expect(sent.headers["transfer-encoding"]).toBeUndefined();
            expect(sha(sent.body)).toBe(sha(bytes));
        });
    }

    it("under exactly the name it has here", async () => {
        const names = ["a&b=c+d #1 100% ?.txt", "party \u{1F389}.txt", "cafe\u0301.txt", "caf\u00e9 2.txt", "%2e%2e.txt", "null", " leading and trailing "];
        for (const name of names) await upload(write(name, name));
        expect(api.door.map(a => a.query.file_name)).toEqual(names);
        expect(api.sent).toEqual(names.map(() => ONE));
    });
});

describe("a try that ends without a clear answer is repeated with the same key", () => {
    it("the answer was lost after the file was stored: the repeat stores nothing", async () => {
        api.steps = [loseAnswer];
        const file = await upload(write("a.txt", "hello"));

        expect(api.sent).toEqual([ONE, ONE]);
        expect(new Set(keys()).size).toBe(1);
        expect(api.contents).toEqual(["/a.txt: hello"]);
        expect(file).toMatchObject({ id: "file_1", version: 1 });
    });

    it("the connection broke, then the server was in trouble: the third try stores it", async () => {
        api.steps = [breakConnection, refuse(502, { error: "bad gateway" })];
        await upload(write("a.txt", "hello"));

        expect(api.sent).toEqual([ONE, ONE, ONE]);
        expect(new Set(keys()).size).toBe(1);
        expect(api.door.map(a => a.body.toString())).toEqual(["hello", "hello", "hello"]);
        expect(api.contents).toEqual(["/a.txt: hello"]);
        expect(waits).toEqual([1000, 3000]);
    });

    it("a server that stays in trouble is a failure with its own words, not a reason for the slow way", async () => {
        api.steps = Array.from({ length: 4 }, () => refuse(500, { error: "Storage is not reachable" }));
        const err = await failure(write("a.txt", "hello"));

        expect(err).toBeInstanceOf(ApiError);
        expect(err).toMatchObject({ message: "Storage is not reachable", status: 500 });
        expect(api.sent).toEqual([ONE, ONE, ONE, ONE]);
    });

    it("an earlier try is still running: it waits as told, twice, then takes a new key", async () => {
        api.steps = [stillRunning("7"), stillRunning("2"), stillRunning("5")];
        await upload(write("a.txt", "hello"));

        const [a, b, c, d] = keys();
        expect(api.door).toHaveLength(4);
        expect([b, c]).toEqual([a, a]);
        expect(d).not.toBe(a);
        expect(d).toMatch(UUID_V4);
        expect(waits).toEqual([7000, 2000]);
    });

    it("waits five seconds when it cannot read how long", async () => {
        api.steps = [stillRunning("soon")];
        await upload(write("a.txt", "hello"));
        expect(waits).toEqual([5000]);
    });

    it("comes to an end when every try is said to be running", async () => {
        api.steps = Array.from({ length: 50 }, () => stillRunning("1"));
        const err = await failure(write("a.txt", "hello"));
        expect(err).toMatchObject({ message: "An upload with this idempotency key is in progress", status: 409 });
        expect(new Set(keys()).size).toBe(3);
        expect(api.door).toHaveLength(9);
    });

    it("a key that belongs to another file is replaced at once", async () => {
        api.steps = [refuse(409, { error: "This idempotency key was already used for a different file. Send a new key.", code: "idempotency_key_reused" })];
        await upload(write("a.txt", "hello"));
        expect(new Set(keys()).size).toBe(2);
        expect(api.sent).toEqual([ONE, ONE]);
        expect(waits).toEqual([]);
        expect(api.contents).toEqual(["/a.txt: hello"]);
    });
});

describe("a server that does not answer", () => {
    const MINUTE = 60_000;
    let start: number;
    beforeEach(() => { start = Date.now(); });
    afterEach(() => { setSystemTime(); });
    /** What one upload asks and how long it waits, so many minutes after the start. */
    async function after(minutes: number, path: string, run: (path: string) => Promise<unknown> = failure): Promise<{ sent: string[]; waits: number[] }> {
        setSystemTime(new Date(start + minutes * MINUTE));
        api.asked = [];
        waits = [];
        await run(path);
        return { sent: api.sent, waits };
    }

    it("holds a small file for as long as any call, and a larger one for what its bytes need on a slow line", async () => {
        const limits: number[] = [];
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => { limits.push(ms); return timeout(ms); });
        try {
            for (const size of [5, 100_000, 500_000, LIMIT]) await upload(write("s.bin", new Uint8Array(size)));
        } finally {
            spy.mockRestore();
        }
        const [note, letter, photo, largest] = limits;
        expect(note).toBeGreaterThanOrEqual(30_000);
        expect(note).toBeLessThan(31_000);
        // Sync sends eight changed files at once. On a line of 64 kbit/s that leaves each of them 1 KB a second.
        expect(letter).toBeGreaterThan(100_000);
        expect(photo).toBeGreaterThan(500_000);
        // After five minutes of silence fetch gives up by itself, so only less than that makes a difference.
        expect(letter).toBeLessThan(3 * MINUTE);
        expect(largest).toBe(10 * MINUTE);
    }, 30_000);

    for (const [what, away] of [
        ["cannot be reached", "drop"],
        ["has nothing but errors", { status: 500, body: { ok: false, error: "Storage is not reachable" } }],
    ] as const) {
        it(`and ${what}: for five minutes every file waits for it, later init is asked before the bytes are sent`, async () => {
            const p = write("a.txt", "hello");
            const waited = { sent: [ONE, ONE, ONE, ONE], waits: [1000, 3000, 8000] };
            const asked = { sent: [INIT], waits: [] };
            await client.get(LIMITS); // it was there when the command started
            api.away = away;
            expect([await after(0, p), await after(5, p), await after(5.1, p), await after(60, p)]).toEqual([waited, waited, asked, asked]);

            // It is back: init says so, and the next file goes in one request again.
            api.away = null;
            expect(await after(61, p, upload)).toEqual({ sent: [INIT, "PUT /api/upload/upl_ws_t_1"], waits: [] });
            expect(await after(61, p, upload)).toEqual({ sent: [ONE], waits: [] });
            api.steps = [breakConnection, breakConnection];
            expect((await after(62, p, upload)).waits[0]).toBe(1000);
        });

        it(`and ${what}, not once since the command started: init is asked before the bytes are sent`, async () => {
            const p = write("a.txt", "hello");
            api.away = away;
            await client.get(LIMITS).catch(() => {}); // the question before the upload was waited for long enough
            expect(await after(0, p)).toEqual({ sent: [INIT], waits: [] });

            api.away = null;
            expect(await after(0, p, upload)).toEqual({ sent: [INIT, "PUT /api/upload/upl_ws_t_1"], waits: [] });
            expect(await after(0, p, upload)).toEqual({ sent: [ONE], waits: [] });
        });
    }

    it("has answered when it refuses, too", async () => {
        const p = write("a.txt", "hello");
        for (const status of [402, 403]) {
            client = new DosyaClient(api.url, "dos_test");
            api.away = "drop";
            await after(0, p);
            api.away = { status, body: { ok: false, error: "No" } };
            expect((await after(60, p)).sent).toEqual([INIT]);
            expect((await after(60, p)).sent).toEqual([ONE]);
        }
    });
});

describe("a refusal is final: nothing is sent again, by this way or the slow one", () => {
    const cases: [string, Step, Partial<ApiError>][] = [
        ["a version conflict", refuse(409, { error: "version_conflict", current_version: 4 }), { message: "version_conflict", status: 409 }],
        ["a version conflict that also says when to come back", refuse(409, { error: "version_conflict" }, { "Retry-After": "5" }), { message: "version_conflict", status: 409 }],
        ["a refused file type", refuse(400, { error: "File type .exe is not allowed in this workspace" }), { message: "File type .exe is not allowed in this workspace", status: 400 }],
        ["no space left", refuse(402, { error: "Storage limit reached", code: "storage_full" }), { message: "Storage limit reached", status: 402, code: "storage_full" }],
        ["a folder that is gone (the route's own 404)", refuse(404, { error: "Destination folder not found" }), { message: "Destination folder not found", status: 404 }],
        ["a method the route itself refuses", refuse(405, { error: "Not here" }), { message: "Not here", status: 405 }],
        ["a file over the plan's limit", refuse(413, { error: "Files on this plan may have up to 1 MB" }), { message: "Files on this plan may have up to 1 MB", status: 413 }],
        ["a locked folder", refuse(423, { error: "This folder is locked" }), { message: "This folder is locked", status: 423 }],
        ["a refusal without words", refuse(422, {}), { message: "The request was rejected as invalid (422).", status: 422 }],
        // The sign-in page of a hotel's network answers 200, too.
        ["a 200 that names no file", () => ({ status: 200, body: "<html>", headers: { "Content-Type": "text/html" } }), { message: "Unexpected response (HTTP 200).", status: 200 }],
    ];
    for (const [what, step, want] of cases) {
        it(what, async () => {
            api.steps = [step];
            const err = await failure(write("a.txt", "hello"));
            expect(err).toBeInstanceOf(ApiError);
            expect(err).toMatchObject(want);
            expect((err as ApiError).code).toBe(want.code);
            expect(api.sent).toEqual([ONE]);
            expect(waits).toEqual([]);
        });
    }

    it("a sign-in that has ended, a missing permission and a paused service keep their own errors", async () => {
        const p = write("a.txt", "hello");
        api.steps = [
            refuse(401, { error: "Unauthorized" }),
            refuse(403, { error: "You cannot upload to this workspace" }),
            refuse(503, { error: "surface_disabled", code: "surface_disabled", message: "Back at noon", surface: "cli" }),
        ];
        const ended = await failure(p);
        const forbidden = await failure(p);
        const paused = await failure(p);
        expect(ended).toBeInstanceOf(AuthError);
        expect(ended).toMatchObject({ status: 401 });
        expect(forbidden).toBeInstanceOf(AuthError);
        expect(forbidden).toMatchObject({ status: 403, message: "You cannot upload to this workspace" });
        expect(paused).toBeInstanceOf(MaintenanceError);
        expect(paused).toMatchObject({ message: "Back at noon" });
        expect(api.sent).toEqual([ONE, ONE, ONE]);
    });

    it("a redirect: the file goes to the API or nowhere", async () => {
        const other = new UploadApi();
        await other.start();
        try {
            for (const status of [302, 307, 308]) {
                api.asked = [];
                api.steps = [() => ({ status, body: {}, headers: { Location: `${other.url}/api/upload/file?workspace_id=ws_t&file_name=a.txt` } })];
                const err = await failure(write("a.txt", "hello"));
                expect(err).toBeInstanceOf(ApiError);
                expect(err).toMatchObject({ status });
                expect(api.sent).toEqual([ONE]);
            }
            expect(other.asked).toEqual([]);
        } finally {
            other.stop();
        }
    });

    it("bytes that do not match the checksum: the file changed, and nothing was stored", async () => {
        api.steps = [refuse(400, { error: "hash_mismatch", expected: "a", received: "b" })];
        const err = await failure(write("a.txt", "hello"));
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect((err as Error).message).toContain("do not match the checksum");
        expect((err as Error).message).toContain("Nothing was stored");
        expect(api.sent).toEqual([ONE]);
    });
});

describe("a server that does not take a file in one request gets it in two steps, once", () => {
    const TWO = (n: number) => [ONE, INIT, `PUT /api/upload/upl_ws_t_${n}`];

    it("an older server, which knows nothing of the way: 404 without the mark", async () => {
        api.older = true;
        const file = await upload(write("a.txt", "hello"), { folder: "fld_x" });
        expect(api.sent).toEqual(TWO(1));
        expect(api.contents).toEqual(["fld_x/a.txt: hello"]);
        expect(file).toMatchObject({ version: 1, size_bytes: 5 });
        const put = api.asked.at(-1)!;
        expect(put.headers["x-dosya-sha256"]).toBe(sha("hello"));
    });

    // The mark decides, not the words: the same body with the mark is final (see above).
    for (const [what, step] of [
        ["405 without the mark", () => ({ status: 405, body: { error: "Method not allowed" }, unmarked: true })],
        ["the file is too large for one request", refuse(413, { error: "Files over 50 MB use /api/upload/init and the resumable upload", code: "upload_one_shot_too_large" })],
    ] as const) {
        it(what, async () => {
            api.steps = [step];
            await upload(write("a.txt", "hello"));
            expect(api.sent).toEqual(TWO(1));
            expect(api.contents).toEqual(["/a.txt: hello"]);
        });
    }

    it("a file that changes during the second step is still a failure", async () => {
        api.older = true;
        const p = write("a.txt", "hello");
        api.onBytes = () => writeFileSync(p, "HELLO");
        const err = await failure(p);
        expect(err).toBeInstanceOf(FileChangedAfterSendError);
        expect(api.sent).toEqual(TWO(1));
    });
});

describe("no free upload slot", () => {
    const full = { error: "You have 5 uploads in progress. Wait for them to finish before starting more." };

    for (const [what, body] of [["with the code", { ...full, error_code: CONCURRENT_UPLOAD_LIMIT }], ["in words only", full]] as const) {
        it(`is waited out, with the same key (${what})`, async () => {
            api.steps = [refuse(400, body), refuse(400, body)];
            await upload(write("a.txt", "hello"));
            expect(api.sent).toEqual([ONE, ONE, ONE]);
            expect(new Set(keys()).size).toBe(1);
            expect(waits).toEqual([500, 1500]);
        });
    }

    it("is a failure with the server's code when none gets free", async () => {
        api.steps = Array.from({ length: 20 }, () => refuse(400, { ...full, error_code: CONCURRENT_UPLOAD_LIMIT }));
        const err = await failure(write("a.txt", "hello"));
        expect(err).toBeInstanceOf(ApiError);
        expect(err).toMatchObject({ code: CONCURRENT_UPLOAD_LIMIT, status: 400, message: full.error });
        expect(waits).toEqual([500, 1500, 3000, 5000, 8000]);
        expect(api.door).toHaveLength(6);
    });
});

describe("a file that changes", () => {
    it("between the first look and the end of the read is not sent", async () => {
        const p = write("a.txt", "first");
        const read = onceRead(() => writeFileSync(p, "later")); // same length, as an editor's save
        try {
            const err = await failure(p);
            expect(err).toBeInstanceOf(FileChangedDuringUploadError);
            expect((err as Error).message).toContain("Nothing was stored");
            expect(api.sent).toEqual([]);
        } finally {
            read.mockRestore();
        }
    });

    it("or gives fewer bytes than it should have is not sent", async () => {
        const read = onceRead((bytes) => bytes.slice(0, 3));
        try {
            const err = await failure(write("a.txt", "first"));
            expect(err).toBeInstanceOf(FileChangedDuringUploadError);
            expect((err as Error).message).toContain("3 bytes were read from a 5-byte file");
            expect(api.sent).toEqual([]);
        } finally {
            read.mockRestore();
        }
    });

    it("while it is sent is a failure, although the server stored what arrived", async () => {
        const p = write("a.txt", "first");
        const { mtime } = statSync(p);
        api.onBytes = () => { writeFileSync(p, "later"); utimesSync(p, mtime, mtime); };
        const err = await failure(p);
        expect(err).toBeInstanceOf(FileChangedAfterSendError);
        expect((err as Error).message).toContain("may not match the file");
        expect(api.sent).toEqual([ONE]);
    });
});

describe("progress", () => {
    /** A bar that writes down what it is told. */
    function recorder() {
        const log: string[] = [];
        const progress = (): FileProgress => {
            log.push("new");
            return {
                update: (n) => { log.push(`+${n}`); },
                finish: () => { log.push("finish"); },
                clear: () => { log.push("clear"); },
                createTransform: () => new TransformStream({ transform(c, out) { log.push(`+${c.byteLength}`); out.enqueue(c); } }),
            };
        };
        return { log, progress };
    }

    it("shows the file from the start and counts it once it is stored, not before", async () => {
        const { log, progress } = recorder();
        api.steps = [(_a, ordinary) => { log.push("arrived"); return ordinary(); }];
        await upload(write("a.txt", "hello"), { progress });
        expect(log).toEqual(["new", "+0", "arrived", "finish"]);
    });

    it("a repeat does not count anything twice", async () => {
        const { log, progress } = recorder();
        api.steps = [loseAnswer, stillRunning("1")];
        await upload(write("a.txt", "hello"), { progress });
        expect(log).toEqual(["new", "+0", "finish"]);
    });

    it("a refused file takes its bar away, and so does the change to two steps", async () => {
        const refused = recorder();
        api.steps = [refuse(400, { error: "no" })];
        await failure(write("a.txt", "hello"), { progress: refused.progress });
        expect(refused.log).toEqual(["new", "+0", "clear"]);

        const older = recorder();
        api.older = true;
        await upload(write("a.txt", "hello"), { progress: older.progress });
        expect(older.log).toEqual(["new", "+0", "clear", "new", "+5", "finish"]);
    });

    it("the shared line of a folder upload never goes back and ends at 100%", async () => {
        const out: string[] = [];
        const names = ["a.bin", "b.bin", "c.bin"];
        const batch = new BatchProgress(names.length, 3 * 1000, { out: { write: (s) => { out.push(s); } }, isTTY: true, columns: 200, now: () => out.length * 1000 });
        api.steps = [loseAnswer, stillRunning("1")];
        for (const n of names) {
            const p = write(n, new Uint8Array(1000));
            await uploadSingleFile(client, p, "ws_t", null, (name, size) => batch.startFile(name, size), 2);
        }
        batch.done();
        const percent = out.map(l => /(\d+)%/.exec(l)?.[1]).filter(Boolean).map(Number);
        expect(percent).toEqual([...percent].sort((a, b) => a - b));
        expect(percent.at(-1)).toBe(100);
        expect(out.join("")).toContain("3/3 files");
    });
});

describe("the resume file", () => {
    /** An upload of `body` to a.txt that was interrupted: the server holds its first part. */
    function interrupted(p: string, body: string): string {
        const s = api.openSession({ name: "a.txt", folderId: null, fileId: null, size: body.length }, 3, { 1: Buffer.from(body.slice(0, 3)) });
        saveUploadSession(p, makeSidecar(p, s.id, body.length, s.resumable as unknown as ResumableInfo, { workspace_id: "ws_t", folder_id: null, file_id: null, file_name: "a.txt" }));
        return s.id;
    }

    it("is not written for one request, not even when it fails", async () => {
        const p = write("a.txt", "hello");
        await upload(p);
        api.steps = [refuse(400, { error: "no" })];
        await failure(p);
        expect(readdirSync(dir).filter(n => n !== "config")).toEqual(["a.txt"]);
    });

    it("of an upload that can go on wins over a new request", async () => {
        const p = write("a.txt", "hello");
        const id = interrupted(p, "hello");
        const file = await upload(p);
        expect(api.sent).toEqual([`GET /api/upload/${id}/status`, `PUT /api/upload/${id}/part/2`, `POST /api/upload/${id}/complete`]);
        expect(api.contents).toEqual(["/a.txt: hello"]);
        expect(file.size_bytes).toBe(5);
    });

    it("of another state of the file is given up on the server first", async () => {
        const p = write("a.txt", "hello");
        const id = interrupted(p, "hello");
        writeFileSync(p, "HELLO!");
        await upload(p);
        expect(api.sent).toEqual([`DELETE /api/upload/${id}`, ONE]);
        expect(api.contents).toEqual(["/a.txt: HELLO!"]);
        expect(readdirSync(dir).filter(n => n !== "config")).toEqual(["a.txt"]);
    });
});

describe("the command", () => {
    const env = () => ({ DOSYA_API_BASE: api.url, DOSYA_API_KEY: "dos_test" });
    const run = (...args: string[]) => runCli(["upload", ...args, "-w", "ws_t"], env());

    it("an answer lost after the file was stored: one file, one version, reported once", async () => {
        api.steps = [loseAnswer];
        const p = write("a.txt", "hello");
        const r = await run(p);
        expect(r.exitCode).toBe(0);
        expect(r.stdout.match(/Uploaded/g)).toHaveLength(1);
        expect(r.stdout).toContain("Uploaded: file_1");
        expect(api.sent).toEqual([ONE, ONE]);
        expect(api.door).toHaveLength(2);
        expect(new Set(keys()).size).toBe(1);
        expect(api.contents).toEqual(["/a.txt: hello"]);
    }, SPAWNS);

    it("--json prints the file as before, and a refusal with the server's code", async () => {
        const p = write("a.txt", "hello");
        const ok = await run(p, "--json");
        expect(ok.exitCode).toBe(0);
        expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, file: { id: "file_1", name: "a.txt", size_bytes: 5, version: 1 } });

        api.steps = [refuse(402, { error: "Storage limit reached", code: "storage_full" })];
        const no = await run(p, "--json");
        expect(no.exitCode).toBe(1);
        expect(JSON.parse(no.stdout)).toEqual({ ok: false, error: "Storage limit reached", exit_code: 1, code: "storage_full" });
        expect(api.sent).toEqual([ONE, ONE]);
    }, SPAWNS);

    it("keeps the exit codes of a dead sign-in (3), a missing permission (5) and a paused service (75)", async () => {
        const p = write("a.txt", "hello");
        for (const [status, body, code] of [
            [401, { error: "Unauthorized" }, 3],
            [403, { error: "You cannot upload to this workspace" }, 5],
            [503, { error: "surface_disabled", code: "surface_disabled", message: "Back at noon", surface: "cli" }, 75],
        ] as const) {
            api.steps = [refuse(status, body)];
            expect((await run(p)).exitCode).toBe(code);
        }
        expect(api.door).toHaveLength(3);
    }, SPAWNS);

    it("a folder: small files share a request, one of 5 to 8 MB needs one, a larger one init and a PUT", async () => {
        const tree = join(dir, "tree");
        mkdirSync(tree);
        for (const [name, size] of [["s1.txt", 3], ["s2.txt", 4], ["m.bin", 5 * MB + 1], ["l.bin", LIMIT + 1]] as const) {
            writeFileSync(join(tree, name), new Uint8Array(size));
        }
        const r = await run(tree, "-r", "--json");
        expect(r.exitCode).toBe(0);
        const out = JSON.parse(r.stdout) as { uploaded: number; failed: number; files: { file: { name: string; size_bytes: number } }[] };
        expect(out).toMatchObject({ uploaded: 4, failed: 0 });
        expect(out.files.map(f => f.file.name).sort()).toEqual(["l.bin", "m.bin", "s1.txt", "s2.txt"]);
        const uploads = api.sent.filter(s => s.includes("/api/upload/")).map(s => s.replace(/upl_ws_t_\d+/, "SESSION")).sort();
        expect(uploads).toEqual(["POST /api/upload/batch", INIT, "PUT /api/upload/SESSION", ONE].sort());
        // Into the folder this run made for the tree, like the other three.
        expect(api.door[0].query).toEqual({ workspace_id: "ws_t", file_name: "m.bin", folder_id: "fld_1" });
    }, SPAWNS);

    it("Ctrl-C ends it at once and leaves nothing behind", async () => {
        const p = write("a.bin", new Uint8Array(6 * MB));
        let arrived = () => {};
        const inFlight = new Promise<void>(resolve => { arrived = resolve; });
        // A server that never answers: only the signal can end this upload.
        api.steps = [() => { arrived(); return new Promise<"drop">(() => {}); }];
        const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../../src/index.ts"), "upload", p, "-w", "ws_t"], {
            env: { ...process.env, ...env(), XDG_CONFIG_HOME: join(dir, "config") }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        });
        await inFlight;
        const at = Date.now();
        proc.kill("SIGINT");
        expect(await proc.exited).toBe(130);
        // Not after the client's waits for a lost connection, 12 s in all.
        expect(Date.now() - at).toBeLessThan(5000);
        expect(api.sent).toEqual([ONE]);
        expect(api.files.size).toBe(0);
        expect(readdirSync(dir).filter(n => n !== "config")).toEqual([basename(p)]);
    }, SPAWNS);
});
