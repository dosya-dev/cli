/**
 * The parts of a large file:
 * - init's `parallel_parts: true` says that the server has prepared the upload,
 *   and then all parts go at once. Otherwise the first one goes alone, because
 *   it is the part that prepares it;
 * - an upload that is resumed with a part already stored is past that point;
 * - after a part has failed for good no further part starts;
 * - progress never runs back, and complete comes after the last part.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { uploadMultipart, runResumableUpload, type MultipartOptions, type ResumableInfo } from "../../src/multipart";
import { uploadSingleFile } from "../../src/commands/upload";
import { SyncRemote } from "../../src/sync/remote";
import { DosyaClient } from "../../src/client";
import type { FileProgress } from "../../src/progress";
import { UploadApi } from "../helpers/upload-api";

const PART = 10;
const TOTAL = 5;
const SIZE = 45; // four parts of 10 and one of 5
const ID = "upl_ws_t_1";
const session: ResumableInfo = {
    part_size: PART, total_parts: TOTAL,
    part_upload_url: `/api/upload/${ID}/part`, complete_url: `/api/upload/${ID}/complete`, status_url: `/api/upload/${ID}/status`,
};
const ready: ResumableInfo = { ...session, parallel_parts: true };

let dir: string;
let filePath: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-parts-"));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    filePath = join(dir, "large.bin");
    writeFileSync(filePath, "x".repeat(SIZE));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A server whose parts are answered when the test says so. */
function slowParts(stored: number[] = []) {
    const arrived: number[] = [];
    const log: string[] = [];
    const answers = new Map<number, (status: number) => void>();
    const reply = (status: number, data: unknown) => ({ ok: status < 400, status, headers: new Headers(), data });
    const client = {
        apiBase: "https://api.dosya.dev",
        get: async () => ({
            ok: true, session_id: ID, status: "pending", size_bytes: SIZE, part_size: PART, total_parts: TOTAL,
            bytes_uploaded: stored.length * PART, uploaded_parts: stored, has_multipart: stored.length > 0,
        }),
        request: async (path: string) => {
            if (path.endsWith("/complete")) { log.push("complete"); return reply(200, { ok: true, file: { id: "file_1", name: "large.bin", size_bytes: SIZE, version: 1 } }); }
            const n = Number(path.split("/").pop());
            arrived.push(n);
            const status = await new Promise<number>(resolve => answers.set(n, resolve));
            answers.delete(n);
            log.push(`part ${n}: ${status}`);
            return reply(status, status < 400 ? { ok: true, part_number: n, etag: "opaque" } : { ok: false, error: `part ${n} was refused` });
        },
    };
    return {
        log,
        client: client as unknown as DosyaClient,
        /** The parts that have left once there are so many, and any that follow. Those that leave at once arrive in any order. */
        async started(count: number) {
            await until(() => arrived.length >= count);
            await calm();
            return [...arrived].sort((a, b) => a - b);
        },
        get inFlight() { return answers.size; },
        /** Answer a part once it is on its way. */
        async answer(n: number, status = 200) {
            await until(() => answers.has(n));
            answers.get(n)!(status);
            await calm();
        },
    };
}

/** Time for what must not happen. */
const calm = () => new Promise(resolve => setTimeout(resolve, 40));

/** Waits for what must happen, on a busy machine too, but not as long as a test may take. */
async function until(so: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !so(); i++) await new Promise(resolve => setTimeout(resolve, 10));
}

function start(server: ReturnType<typeof slowParts>, resumable: ResumableInfo, opts: Partial<MultipartOptions> = {}) {
    const done = uploadMultipart({ client: server.client, filePath, size: SIZE, sessionId: ID, resumable, concurrency: 3, bar: null, ...opts });
    const outcome = done.then(f => f.id, (e: Error) => e);
    return { outcome };
}

describe("a server that has prepared the upload", () => {
    it("gets all parts at once, never more than the limit, and complete after the last one", async () => {
        const server = slowParts();
        const { outcome } = start(server, ready);
        expect(await server.started(3)).toEqual([1, 2, 3]);

        // In any order: part 1 is the last to be answered.
        await server.answer(3);
        expect(await server.started(4)).toEqual([1, 2, 3, 4]);
        expect(server.inFlight).toBe(3);
        await server.answer(2);
        await server.answer(4);
        await server.answer(5);
        expect(server.log).not.toContain("complete");
        await server.answer(1);
        expect(await outcome).toBe("file_1");
        expect(server.log).toEqual(["part 3: 200", "part 2: 200", "part 4: 200", "part 5: 200", "part 1: 200", "complete"]);
    });
});

describe("a server that has not said so", () => {
    for (const parallel_parts of [undefined, false, null, 1, "true"]) {
        it(`gets the first part alone (parallel_parts: ${JSON.stringify(parallel_parts)})`, async () => {
            const server = slowParts();
            const { outcome } = start(server, { ...session, parallel_parts } as ResumableInfo);
            expect(await server.started(1)).toEqual([1]);
            await server.answer(1);
            expect(await server.started(4)).toEqual([1, 2, 3, 4]);
            for (const n of [2, 3, 4, 5]) await server.answer(n);
            expect(await outcome).toBe("file_1");
        });
    }
});

describe("an upload that is resumed", () => {
    it("sends the missing parts at once when the server holds one", async () => {
        const server = slowParts([2]);
        const { outcome } = start(server, session, { resumed: true });
        expect(await server.started(3)).toEqual([1, 3, 4]);
        for (const n of [1, 3, 4, 5]) await server.answer(n);
        expect(await outcome).toBe("file_1");
        expect(await server.started(4)).toEqual([1, 3, 4, 5]);
    });

    it("sends the first part alone when the server holds none, whatever the resume file says", async () => {
        const server = slowParts();
        const { outcome } = start(server, ready, { resumed: true });
        expect(await server.started(1)).toEqual([1]);
        for (const n of [1, 2, 3, 4, 5]) await server.answer(n);
        expect(await outcome).toBe("file_1");
    });
});

describe("a part that fails for good", () => {
    for (const [what, failing, other] of [["the first", 1, 2], ["another", 2, 1]] as const) {
        it(`${what} one: no further part starts, the running one ends, then the error`, async () => {
            const server = slowParts();
            const { outcome } = start(server, ready, { concurrency: 2 });
            let settled = false;
            void outcome.then(() => { settled = true; });
            expect(await server.started(2)).toEqual([1, 2]);
            await server.answer(failing, 400);
            expect(await server.started(2)).toEqual([1, 2]);
            expect(settled).toBe(false);

            await server.answer(other);
            expect(((await outcome) as Error).message).toBe(`part ${failing} was refused`);
            expect(await server.started(2)).toEqual([1, 2]);
            expect(server.log).not.toContain("complete");
        });
    }
});

describe("progress of parts sent at once", () => {
    it("counts each part once, when it is stored, and starts at what is there already", async () => {
        const server = slowParts([3]);
        const counted: number[] = [];
        const bar = { update: (n: number) => { counted.push(n); }, finish() {}, clear() {}, createTransform() { throw new Error("unused"); } } as FileProgress;
        const { outcome } = start(server, session, { resumed: true, bar });
        await server.started(3);
        expect(counted).toEqual([PART]);
        for (const n of [4, 1, 5, 2]) await server.answer(n);
        expect(await outcome).toBe("file_1");
        expect(counted).toEqual([PART, PART, PART, 5, PART]);
        expect(counted.reduce((a, b) => a + b)).toBe(SIZE);
    });
});

describe("the resume file", () => {
    it("does not remember that the parts could go at once", async () => {
        const server = slowParts();
        const done = runResumableUpload({
            client: server.client, filePath, size: SIZE,
            dest: { workspace_id: "ws_t", folder_id: null, file_id: null, file_name: "large.bin" },
            init: async () => ({ session_id: ID, upload_url: `/api/upload/${ID}`, resumable: ready }),
            multipart: { concurrency: 5 },
        });
        expect(await server.started(5)).toEqual([1, 2, 3, 4, 5]);
        const saved = JSON.parse(readFileSync(`${filePath}.dosya-upload`, "utf8")) as { resumable: unknown };
        expect(saved.resumable).toEqual(session);

        for (const n of [1, 2, 3, 4, 5]) await server.answer(n);
        await done;
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
    });
});

describe("both ways to upload a large file", () => {
    const MB = 1024 * 1024;
    const api = new UploadApi();
    beforeAll(() => api.start());
    afterAll(() => api.stop());

    const ways = {
        "dosya upload": (client: DosyaClient) => uploadSingleFile(client, filePath, "ws_t", null, null, 3),
        sync: (client: DosyaClient) => new SyncRemote(client, "ws_t").uploadViaInit(filePath, "large.bin", 8 * MB + 1, "", null, null),
    };
    for (const [what, send] of Object.entries(ways)) {
        for (const parallel of [true, undefined]) {
            it(`${what}: ${parallel ? "part 2 leaves before part 1 is answered" : "part 2 waits for the answer to part 1"}`, async () => {
                api.reset();
                writeFileSync(filePath, new Uint8Array(8 * MB + 1).fill(3));
                api.partSize = 5 * MB;
                api.parallelParts = parallel;
                let second = () => {};
                const arrived = new Promise<string>(resolve => { second = () => resolve("with part 2"); });
                let first = "";
                // Part 1 is answered once part 2 is there, or after a while without it.
                api.onPart = async (n) => {
                    if (n === 2) return second();
                    first = await Promise.race([arrived, new Promise<string>(resolve => setTimeout(() => resolve("alone"), parallel ? 5000 : 200))]);
                };

                await send(new DosyaClient(api.url, "dos_test"));
                expect(first).toBe(parallel ? "with part 2" : "alone");
                expect([...api.files.values()].map(f => f.versions.map(v => v.length))).toEqual([[8 * MB + 1]]);
                expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
            }, 30_000);
        }

        it(`${what}: parts that share a slow line get the time they need`, async () => {
            api.reset();
            writeFileSync(filePath, new Uint8Array(8 * MB + 1).fill(3));
            api.partSize = 5 * MB;
            api.parallelParts = true;
            api.onPart = () => new Promise(resolve => setTimeout(resolve, 1500));
            // Longer than an ordinary call may take, a second here.
            await send(new DosyaClient(api.url, "dos_test", 1000));
            expect(api.sent.filter(s => s.includes("/part/"))).toHaveLength(2);
            expect(api.files.size).toBe(1);
        }, 30_000);
    }

    it("a redirect takes no part to another server", async () => {
        api.reset();
        writeFileSync(filePath, new Uint8Array(8 * MB + 1).fill(3));
        api.partSize = 5 * MB;
        const other = new UploadApi();
        await other.start();
        api.onPart = () => ({ status: 307, body: {}, headers: { Location: `${other.url}/api/upload/file?workspace_id=ws_t&file_name=part` } });
        try {
            await expect(ways["dosya upload"](new DosyaClient(api.url, "dos_test"))).rejects.toThrow("Part 1 failed: HTTP 307");
            expect(other.asked).toEqual([]);
        } finally {
            other.stop();
        }
    }, 30_000);
});
