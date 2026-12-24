/**
 * Upload integrity and recovery:
 * - a file rewritten while its parts are being sent is never completed;
 * - the whole file's SHA-256 travels with the complete call and a single PUT;
 * - a resume file whose session the server no longer has is replaced by a
 *   fresh session instead of failing every run;
 * - a full upload-slot budget is waited out, whichever shape the server uses;
 * - the CLI's own temp files are never uploaded by a folder upload.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, existsSync, statSync, utimesSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import {
    uploadMultipart, loadUploadSession, saveUploadSession, makeSidecar, runResumableUpload,
    FileChangedDuringUploadError, isCliTempName, SHA256_HEADER,
    type ResumableInfo, type UploadDestination,
} from "../../src/multipart";
import { walkDir } from "../../src/commands/upload";
import { DosyaClient, errorCodeOf, CONCURRENT_UPLOAD_LIMIT } from "../../src/client";
import { ApiError } from "../../src/errors";
import { runCli } from "../helpers";

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

let dir: string;
let filePath: string;
const SIZE = 25;
const DEST: UploadDestination = { workspace_id: "ws_t", folder_id: null, file_id: null, file_name: "payload.bin" };

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-upint-"));
    filePath = join(dir, "payload.bin");
    writeFileSync(filePath, "a".repeat(SIZE));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const resumable = (id: string): ResumableInfo => ({
    part_size: 10, total_parts: 3,
    part_upload_url: `/api/upload/${id}/part`,
    complete_url: `/api/upload/${id}/complete`,
    status_url: `/api/upload/${id}/status`,
});

/** A DosyaClient stand-in: records calls, lets a test act when a part is sent. */
function fakeClient(onPart?: (n: number) => void) {
    const calls: { method: string; path: string; headers: Record<string, string> }[] = [];
    const client = {
        apiBase: "https://api.dosya.dev",
        async get(path: string) {
            calls.push({ method: "GET", path, headers: {} });
            return { ok: true, status: "pending", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: 0, uploaded_parts: [], has_multipart: false };
        },
        async request(path: string, init: { method?: string; headers?: Record<string, string> }) {
            calls.push({ method: init.method ?? "GET", path, headers: init.headers ?? {} });
            if (path.endsWith("/complete")) {
                return { ok: true, status: 200, headers: new Headers(), data: { ok: true, file: { id: "file_1", name: "payload.bin", size_bytes: SIZE, version: 1 } } };
            }
            if (init.method === "DELETE") return { ok: true, status: 200, headers: new Headers(), data: { ok: true } };
            const n = Number(path.split("/").pop());
            onPart?.(n);
            return { ok: true, status: 201, headers: new Headers(), data: { ok: true, part_number: n, etag: `t${n}` } };
        },
    };
    return { client, calls };
}

describe("a file that changes during a multipart upload", () => {
    it("is not completed: the session is dropped and the error says why", async () => {
        const { client, calls } = fakeClient(n => {
            // After part 1 went out, the file is rewritten at the same size.
            if (n === 1) writeFileSync(filePath, "b".repeat(SIZE));
        });
        const err = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 1, bar: null,
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(err.message).toContain("changed while it was being uploaded");
        expect(calls.some(c => c.path.endsWith("/complete"))).toBe(false);
        expect(calls.some(c => c.method === "DELETE" && c.path === "/api/upload/upl_ws_t_1")).toBe(true);
    });

    it("even when the rewrite puts the old modification time back", async () => {
        const { mtime } = statSync(filePath);
        const { client, calls } = fakeClient(n => {
            if (n === 2) { writeFileSync(filePath, "c".repeat(SIZE)); utimesSync(filePath, mtime, mtime); }
        });
        const err = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 1, bar: null,
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(calls.some(c => c.path.endsWith("/complete"))).toBe(false);
    });

    it("refuses before sending anything when the size no longer matches the session", async () => {
        writeFileSync(filePath, "a".repeat(SIZE + 1));
        const { client, calls } = fakeClient();
        const err = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 2, bar: null,
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(calls.filter(c => c.method === "PUT")).toEqual([]);
    });

    it("an untouched file completes with the whole file's SHA-256", async () => {
        const { client, calls } = fakeClient();
        await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 3, bar: null,
        });
        const complete = calls.find(c => c.path.endsWith("/complete"))!;
        expect(complete.headers[SHA256_HEADER]).toBe(sha("a".repeat(SIZE)));
    });

    it("drops the resume file when the change is detected, so the next run starts clean", async () => {
        const { client } = fakeClient(n => { if (n === 1) writeFileSync(filePath, "d".repeat(SIZE)); });
        const err = await runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST,
            init: async () => ({ session_id: "upl_ws_t_1", upload_url: "/api/upload/upl_ws_t_1", resumable: resumable("upl_ws_t_1") }),
            multipart: { concurrency: 1 },
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
    });
});

describe("resume after a same-size rewrite", () => {
    it("is refused when the old modification time was put back (change time differs)", async () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_t_1", SIZE, resumable("upl_ws_t_1"), DEST));
        expect(loadUploadSession(filePath, SIZE, "https://api.dosya.dev", DEST)).not.toBeNull();
        const { mtime } = statSync(filePath);
        await Bun.sleep(20); // the change time must move past the sidecar's
        writeFileSync(filePath, "z".repeat(SIZE));
        utimesSync(filePath, mtime, mtime);
        expect(loadUploadSession(filePath, SIZE, "https://api.dosya.dev", DEST)).toBeNull();
    });

    it("is refused when the file was replaced by another one (new inode)", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_t_1", SIZE, resumable("upl_ws_t_1"), DEST));
        const { mtime } = statSync(filePath);
        const other = join(dir, "other.bin");
        writeFileSync(other, "y".repeat(SIZE));
        utimesSync(other, mtime, mtime);
        rmSync(filePath);
        Bun.spawnSync(["mv", other, filePath]);
        expect(loadUploadSession(filePath, SIZE, "https://api.dosya.dev", DEST)).toBeNull();
    });

    it("never resumes a resume file written without change time and inode", () => {
        const sc = makeSidecar(filePath, "upl_ws_t_1", SIZE, resumable("upl_ws_t_1"), DEST) as unknown as Record<string, unknown>;
        delete sc.ctime_ns;
        delete sc.ino;
        saveUploadSession(filePath, sc as never);
        expect(loadUploadSession(filePath, SIZE, "https://api.dosya.dev", DEST)).toBeNull();
    });
});

describe("slot-limit codes", () => {
    it("keeps the server's error_code and infers it for the older prose-only answer", () => {
        expect(errorCodeOf(400, { error_code: CONCURRENT_UPLOAD_LIMIT, error: "x" }, "x")).toBe(CONCURRENT_UPLOAD_LIMIT);
        expect(errorCodeOf(400, { error: "You have 5 uploads in progress." }, "You have 5 uploads in progress.")).toBe(CONCURRENT_UPLOAD_LIMIT);
        expect(errorCodeOf(409, { error: "You have 1 upload in progress" }, "You have 1 upload in progress")).toBe(CONCURRENT_UPLOAD_LIMIT);
        expect(errorCodeOf(400, { error: "File type not allowed" }, "File type not allowed")).toBeUndefined();
        expect(errorCodeOf(500, { error: "uploads in progress" }, "uploads in progress")).toBeUndefined();
    });

    it("reaches ApiError.code through client.post and through a raw request's data", async () => {
        const server = Bun.serve({
            port: 0,
            fetch: () => Response.json({ ok: false, error: "You have 5 uploads in progress. Wait.", error_code: "concurrent_upload_limit" }, { status: 400 }),
        });
        try {
            const client = new DosyaClient(`http://localhost:${server.port}`, "dos_test");
            const err = await client.post("/api/upload/init", {}).catch((e: unknown) => e) as ApiError;
            expect(err).toBeInstanceOf(ApiError);
            expect(err.code).toBe(CONCURRENT_UPLOAD_LIMIT);
            const raw = await client.request<{ error_code?: string }>("/api/upload/init", { method: "POST", body: {} });
            expect(raw.data.error_code).toBe(CONCURRENT_UPLOAD_LIMIT);
        } finally {
            server.stop(true);
        }
    });
});

describe("folder upload skips the CLI's own temp files", () => {
    it("recognises every temp name the CLI writes", () => {
        for (const n of [
            "a.bin.dosya-upload", "a.bin.dosya-upload.123.tmp", "a.bin.dosya-download", "a.bin.dosya-download.77.tmp",
            "a.bin.dosya-part", "a.bin.dosya-partial", "a.bin.0a1b2c3d4e5f.dosya-partial", ".dosya-case-probe-1a2b3c4d-a",
        ]) expect(isCliTempName(n), n).toBe(true);
        for (const n of ["a.bin", "notes.dosya", "dosya-part.txt", "a.dosya-partial.txt"]) expect(isCliTempName(n), n).toBe(false);
    });

    it("walkDir leaves them out", () => {
        mkdirSync(join(dir, "sub"));
        for (const n of ["x.iso.dosya-part", "x.iso.dosya-download", "sub/y.mov.dosya-partial", "sub/keep.txt"]) writeFileSync(join(dir, n), "x");
        const { files } = walkDir(dir);
        expect(files.map(f => f.slice(dir.length + 1)).sort()).toEqual(["payload.bin", "sub/keep.txt"]);
    });
});

// ── End to end: `dosya upload` against a mock API ──

interface Seen { method: string; path: string; headers: Headers }
let server: ReturnType<typeof Bun.serve>;
let seen: Seen[] = [];
let slotRefusals = 0;
let slotShape: "code" | "prose" = "code";
let deadStatus = 404;
let multipart = true;

beforeAll(() => {
    let n = 0;
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const p = url.pathname;
            seen.push({ method: req.method, path: p, headers: req.headers });
            if (p.endsWith("/upload-limits")) return Response.json({ ok: true });
            // The small test file stands for a large one: this server does
            // not take it in one request.
            if (p === "/api/upload/file") return Response.json({ ok: false, error: "Upload session not found" }, { status: 404 });
            if (p === "/api/upload/init") {
                if (slotRefusals > 0) {
                    slotRefusals--;
                    const body = slotShape === "code"
                        ? { ok: false, error: "You have 5 uploads in progress. Wait for them to finish before starting more.", error_code: "concurrent_upload_limit" }
                        : { ok: false, error: "You have 5 uploads in progress. Wait for them to finish before starting more." };
                    return Response.json(body, { status: 400 });
                }
                const id = `upl_ws_t_new${++n}`;
                const size = (await req.json() as { file_size: number }).file_size;
                return Response.json({
                    ok: true, session_id: id, upload_url: `/api/upload/${id}`, file_name: "payload.bin", file_size: size,
                    resumable: multipart ? { ...resumable(id), total_parts: Math.max(1, Math.ceil(size / 10)) } : null,
                });
            }
            const m = /^\/api\/upload\/([^/]+)(\/.*)?$/.exec(p);
            if (m) {
                const [, id, rest] = m;
                if (id === "upl_ws_t_dead") {
                    if (rest === "/status" && deadStatus === 404) return Response.json({ ok: false, error: "Upload session not found" }, { status: 404 });
                    if (rest === "/status") return Response.json({ ok: true, session_id: id, status: "complete", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: SIZE, uploaded_parts: [1, 2, 3], has_multipart: true });
                    return Response.json({ ok: false, error: "Upload session not found" }, { status: 404 });
                }
                if (rest === "/status") return Response.json({ ok: true, session_id: id, status: "pending", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: 0, uploaded_parts: [], has_multipart: false });
                if (rest?.startsWith("/part/")) return Response.json({ ok: true, part_number: Number(rest.split("/").pop()), etag: "opaque" });
                const file = { id: "file_1", name: "payload.bin", size_bytes: SIZE, version: 1 };
                if (rest === "/complete" || (req.method === "PUT" && !rest)) {
                    await req.arrayBuffer();
                    return Response.json({ ok: true, file });
                }
            }
            return Response.json({ ok: false, error: "not found" }, { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => { seen = []; slotRefusals = 0; slotShape = "code"; deadStatus = 404; multipart = true; });

const upload = (...extra: string[]) => runCli(
    ["upload", filePath, "-w", "ws_t", "--json", ...extra],
    { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
);

describe("dosya upload with a resume file whose session is gone", () => {
    const plantDead = () => {
        const apiBase = `http://localhost:${server.port}`;
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_t_dead", SIZE, resumable("upl_ws_t_dead"), DEST));
        expect(loadUploadSession(filePath, SIZE, apiBase, DEST)).not.toBeNull();
    };

    for (const kind of [404, "complete"] as const) {
        it(`starts a fresh session (status ${kind}) and sends nothing to the dead one`, async () => {
            deadStatus = kind === 404 ? 404 : 200;
            plantDead();
            const r = await upload();
            expect(r.exitCode).toBe(0);
            expect(JSON.parse(r.stdout).file.id).toBe("file_1");
            expect(seen.filter(s => s.path.startsWith("/api/upload/upl_ws_t_dead/") && s.method !== "GET")).toEqual([]);
            expect(seen.filter(s => s.path === "/api/upload/init")).toHaveLength(1);
            expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
            // And the next run is an ordinary upload.
            expect((await upload()).exitCode).toBe(0);
        });
    }

    it("sends the SHA-256 on complete", async () => {
        const r = await upload();
        expect(r.exitCode).toBe(0);
        const complete = seen.find(s => s.path.endsWith("/complete"))!;
        expect(complete.headers.get("x-dosya-sha256")).toBe(sha("a".repeat(SIZE)));
    });

    it("sends the SHA-256 on a single PUT too", async () => {
        multipart = false;
        const r = await upload();
        expect(r.exitCode).toBe(0);
        const put = seen.find(s => s.method === "PUT" && /^\/api\/upload\/upl_[^/]+$/.test(s.path))!;
        expect(put.headers.get("x-dosya-sha256")).toBe(sha("a".repeat(SIZE)));
    });
});

describe("dosya upload waits for a free upload slot", () => {
    for (const shape of ["code", "prose"] as const) {
        it(`retries init after a full slot budget (${shape === "code" ? "error_code" : "message only"})`, async () => {
            slotShape = shape;
            slotRefusals = 2;
            const r = await upload();
            expect(r.exitCode).toBe(0);
            expect(seen.filter(s => s.path === "/api/upload/init")).toHaveLength(3);
        });
    }
});
