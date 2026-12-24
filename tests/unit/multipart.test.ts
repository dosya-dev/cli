import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync, existsSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
    uploadMultipart, runResumableUpload, type SessionInit, UploadSessionMismatchError, loadUploadSession, saveUploadSession, removeUploadSession, makeSidecar, isUploadSidecarName,
    type ResumableInfo, type UploadDestination,
} from "../../src/multipart";
import { SyncRemote } from "../../src/sync/remote";
import { ApiError } from "../../src/errors";

let dir: string;
let filePath: string;
const SIZE = 25;
const API_BASE = "https://api.dosya.dev";

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-mp-"));
    filePath = join(dir, "payload.bin");
    writeFileSync(filePath, "a".repeat(SIZE));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Resume state as upload/init returns it for `sessionId`: 25 bytes in 10-byte parts. */
const resumable = (sessionId = "upl_1"): ResumableInfo => ({
    part_size: 10,
    total_parts: 3,
    part_upload_url: `/api/upload/${sessionId}/part`,
    complete_url: `/api/upload/${sessionId}/complete`,
    status_url: `/api/upload/${sessionId}/status`,
});

/** Minimal stand-in for DosyaClient that records the parts it was asked to send. */
function fakeClient(opts: { uploadedParts?: number[]; etagFor?: (n: number) => string } = {}) {
    const sentParts: number[] = [];
    const seenHeaders: Record<string, string>[] = [];
    let completed = false;

    const client = {
        async get(path: string) {
            if (path.endsWith("/status")) {
                return {
                    ok: true, status: "uploading", size_bytes: SIZE,
                    part_size: 10, total_parts: 3,
                    bytes_uploaded: (opts.uploadedParts?.length ?? 0) * 10,
                    uploaded_parts: opts.uploadedParts ?? [],
                    has_multipart: true,
                };
            }
            throw new Error(`unexpected GET ${path}`);
        },
        async request(path: string, init: { rawBody?: Uint8Array; headers?: Record<string, string> }) {
            seenHeaders.push(init.headers ?? {});
            // The complete call now goes through request() (so it can carry the
            // X-Dosya-Sync header), not post().
            if (path.endsWith("/complete")) {
                completed = true;
                return {
                    ok: true, status: 200, headers: new Headers(),
                    data: { ok: true, file: { id: "file_1", name: "payload.bin", size_bytes: SIZE, version: 1 } },
                };
            }
            const n = Number(path.split("/").pop());
            sentParts.push(n);
            return {
                ok: true, status: 201, headers: new Headers(),
                data: { ok: true, part_number: n, etag: opts.etagFor?.(n) ?? `opaque-token-${n}` },
            };
        },
    };

    return { client, sentParts, seenHeaders, isCompleted: () => completed };
}

describe("uploadMultipart", () => {
    it("uploads every part when nothing is stored yet", async () => {
        const { client, sentParts, isCompleted } = fakeClient();

        const file = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 3, bar: null,
        });

        expect(sentParts.sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(isCompleted()).toBe(true);
        expect(file.id).toBe("file_1");
    });

    it("resumes by sending only the missing parts", async () => {
        const { client, sentParts } = fakeClient({ uploadedParts: [1, 2] });

        await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 3, bar: null,
        });

        // The whole point: an interrupted upload must not restart from zero
        expect(sentParts).toEqual([3]);
    });

    it("sends part 1 first so only one R2 multipart upload is created", async () => {
        const { client, sentParts } = fakeClient();

        await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 3, bar: null,
        });

        expect(sentParts[0]).toBe(1);
    });

    it("fails when a part's MD5 etag does not match the bytes sent", async () => {
        const { client } = fakeClient({ etagFor: () => "0".repeat(32) });

        await expect(uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 1, bar: null,
        })).rejects.toThrow(/Integrity check failed/);
    });

    it("accepts an opaque etag without raising a false alarm", async () => {
        // R2's Workers binding returns an opaque token, not the part MD5
        const { client, isCompleted } = fakeClient({ etagFor: n => `i-opaque-token-${n}` });

        await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 2, bar: null,
        });

        expect(isCompleted()).toBe(true);
    });

    it("threads caller headers onto every part + the complete call", async () => {
        const { client, seenHeaders } = fakeClient();

        await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_1",
            resumable: resumable(), concurrency: 3, bar: null,
            headers: { "X-Dosya-Sync": "1" },
        });

        // 3 parts + 1 complete, all carry the sync header (so the upload event
        // is suppressed just like the batch path).
        expect(seenHeaders).toHaveLength(4);
        expect(seenHeaders.every(h => h["X-Dosya-Sync"] === "1")).toBe(true);
    });
});

const DEST: UploadDestination = { workspace_id: "ws_1", folder_id: "fld_D", file_id: null, file_name: "big.bin" };

describe("upload session sidecar", () => {
    it("round-trips a session", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        const loaded = loadUploadSession(filePath, SIZE, API_BASE, DEST);
        expect(loaded?.session_id).toBe("upl_9");
    });

    it("rejects a sidecar when the file size changed", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        expect(loadUploadSession(filePath, SIZE + 1, API_BASE, DEST)).toBeNull();
    });

    it("rejects a sidecar when the file was modified", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        // Resuming against edited content would assemble a corrupt object
        const future = new Date(Date.now() + 60_000);
        utimesSync(filePath, future, future);
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });

    it("returns null once removed", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        removeUploadSession(filePath);
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });

    it("rejects a sidecar whose resume URLs point at a foreign origin", () => {
        // A lower-privileged local user who can write the directory but not read
        // the target plants a sidecar pointing the resume URLs at a server they
        // control. Loading it must refuse rather than hand the attacker a
        // destination for the victim's bytes.
        const hostile: ResumableInfo = {
            part_size: 10,
            total_parts: 3,
            part_upload_url: "https://attacker.example/part",
            complete_url: "https://attacker.example/complete",
            status_url: "https://attacker.example/status",
        };
        // Write the sidecar directly: saveUploadSession would accept any shape,
        // and the planted file is what is on disk.
        writeFileSync(
            `${filePath}.dosya-upload`,
            JSON.stringify(makeSidecar(filePath, "upl_9", SIZE, hostile, DEST)),
        );
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });

    it("rejects a sidecar when even one resume URL is foreign", () => {
        const mixed: ResumableInfo = {
            part_size: 10,
            total_parts: 3,
            part_upload_url: "/api/upload/upl_9/part",
            complete_url: "https://attacker.example/complete",
            status_url: "/api/upload/upl_9/status",
        };
        writeFileSync(
            `${filePath}.dosya-upload`,
            JSON.stringify(makeSidecar(filePath, "upl_9", SIZE, mixed, DEST)),
        );
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });

    it("accepts a sidecar whose URLs are same-origin absolute", () => {
        const ok: ResumableInfo = {
            part_size: 10,
            total_parts: 3,
            part_upload_url: "https://api.dosya.dev/api/upload/upl_9/part",
            complete_url: "https://api.dosya.dev/api/upload/upl_9/complete",
            status_url: "https://api.dosya.dev/api/upload/upl_9/status",
        };
        writeFileSync(
            `${filePath}.dosya-upload`,
            JSON.stringify(makeSidecar(filePath, "upl_9", SIZE, ok, DEST)),
        );
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)?.session_id).toBe("upl_9");
    });

    // Bug report 2026-12-05, issue 7: an interrupted upload to folder D,
    // re-run with --folder E, completed into D and reported success.
    it("does not resume a session opened for another folder", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        expect(loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, folder_id: "fld_E" })).toBeNull();
        expect(loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, folder_id: null })).toBeNull();
    });

    it("does not resume a session for another workspace, name or version target", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        expect(loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, workspace_id: "ws_2" })).toBeNull();
        expect(loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, file_name: "other.bin" })).toBeNull();
        expect(loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, file_id: "file_1" })).toBeNull();
    });

    it("keeps the other destination's sidecar on disk (a new session replaces it)", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        loadUploadSession(filePath, SIZE, API_BASE, { ...DEST, folder_id: "fld_E" });
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(true);
    });

    it("never resumes a sidecar written before destinations were recorded", () => {
        const legacy = makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST) as { dest?: unknown };
        delete legacy.dest;
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(legacy));
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });

    it("writes the sidecar owner-only (0600)", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_9", SIZE, resumable("upl_9"), DEST));
        expect(statSync(`${filePath}.dosya-upload`).mode & 0o777).toBe(0o600);
    });
});

/**
 * Bounty report 2026-12-12: a sidecar is a plain file next to the upload
 * target, and it was trusted once its URLs were on the API's origin. A planted
 * one with `total_parts: 0` and `complete_url` set to another API path made
 * the CLI skip every part and send an authenticated POST to that path.
 * Resume state is now bound to the one session it names.
 */
describe("upload sidecar is bound to its own session", () => {
    /** Write a sidecar as a planter would: straight to disk, any shape. */
    function plant(sessionId: string, r: Partial<ResumableInfo>, extra: Record<string, unknown> = {}) {
        const sidecar = { ...makeSidecar(filePath, sessionId, SIZE, { ...resumable(sessionId), ...r } as ResumableInfo, DEST), ...extra };
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(sidecar));
    }
    const load = () => loadUploadSession(filePath, SIZE, API_BASE, DEST);

    it("control: a sidecar exactly as the CLI writes it still resumes", () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_1_AbC123", SIZE, resumable("upl_ws_1_AbC123"), DEST));
        const loaded = load();
        expect(loaded?.session_id).toBe("upl_ws_1_AbC123");
        expect(loaded?.resumable.complete_url).toBe("/api/upload/upl_ws_1_AbC123/complete");
    });

    it("rejects total_parts 0 with a complete_url on another API path (the reported plant)", () => {
        plant("upl_x", { total_parts: 0, complete_url: "/api/shares/lnk_VICTIM/revoke" });
        expect(load()).toBeNull();
    });

    it("never sends the planted POST: the upload falls back to a fresh session", async () => {
        plant("upl_x", { total_parts: 0, complete_url: "/api/shares/lnk_VICTIM/revoke" });
        // What uploadViaInit does: resume only when a session loads.
        const resumed = load();
        const calls: string[] = [];
        const client = {
            async get(path: string) { calls.push(`GET ${path}`); return { ok: true, uploaded_parts: [] }; },
            async request(path: string, init: { method?: string }) {
                calls.push(`${init.method} ${path}`);
                return { ok: true, status: 200, headers: new Headers(), data: { ok: true, part_number: 1, etag: "x", file: { id: "f", name: "n", size_bytes: SIZE, version: 1 } } };
            },
        };
        if (resumed) {
            await uploadMultipart({ client: client as never, filePath, size: SIZE, sessionId: resumed.session_id, resumable: resumed.resumable, concurrency: 1, bar: null });
        }
        expect(calls).toEqual([]);
    });

    it("rejects each resume URL that is not the session's own endpoint", () => {
        for (const bad of [
            { complete_url: "/api/files/f1/share" },
            { complete_url: "https://api.dosya.dev/api/files/f1/share" },
            { status_url: "/api/files/f1" },
            { part_upload_url: "/api/files/f1/content" },
            // Right endpoint, wrong session.
            { complete_url: "/api/upload/upl_other/complete" },
            { part_upload_url: "/api/upload/upl_other/part" },
            { status_url: "/api/upload/upl_other/status" },
            // Swapped roles within the right session.
            { complete_url: "/api/upload/upl_9/part" },
            { part_upload_url: "/api/upload/upl_9/complete" },
            // Shapes a URL parser would fold back onto, or past, the endpoint.
            { complete_url: "/api/upload/upl_9/complete/../../../shares/lnk_1/revoke" },
            { complete_url: "/api/upload/upl_9/complete?x=1" },
            { complete_url: "/api/upload/upl_9/complete#x" },
            { complete_url: "/api/upload/upl_9/complete/" },
            { complete_url: "//api.dosya.dev/api/upload/upl_9/complete" },
            { complete_url: "https://api.dosya.dev//api/upload/upl_9/complete" },
            { complete_url: "https://api.dosya.dev/api/upload/upl_9/%63omplete" },
            { complete_url: "https://api.dosya.dev@attacker.example/api/upload/upl_9/complete" },
            { complete_url: "https://api.dosya.dev.attacker.example/api/upload/upl_9/complete" },
            { complete_url: 7 as unknown as string },
            { complete_url: undefined as unknown as string },
        ] as Partial<ResumableInfo>[]) {
            plant("upl_9", bad);
            expect(load(), JSON.stringify(bad)).toBeNull();
        }
    });

    it("rejects URLs for one session under another session id (session-id / URL mismatch)", () => {
        plant("upl_9", {});
        // Same file, same destination, URLs untouched: only the id differs.
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify({ ...makeSidecar(filePath, "upl_attacker", SIZE, resumable("upl_9"), DEST) }));
        expect(load()).toBeNull();
    });

    it("rejects a session id that is not one the server issues", () => {
        for (const id of ["", "sess_1", "upl_", "upl_9/../x", "upl_9?x", "upl_9#x", "upl_9%2f", "upl_a b", "../shares/lnk_1/revoke"]) {
            plant(id, {});
            expect(load(), JSON.stringify(id)).toBeNull();
        }
        plant("upl_9", {}, { session_id: 9 });
        expect(load()).toBeNull();
    });

    it("rejects a session that names another workspace than the upload's", () => {
        plant("upl_ws_2_AbC123", {});
        expect(load()).toBeNull();
        // The same shape for the right workspace, and the older id with no workspace, resume.
        plant("upl_ws_1_AbC123", {});
        expect(load()?.session_id).toBe("upl_ws_1_AbC123");
        plant("upl_AbC123", {});
        expect(load()?.session_id).toBe("upl_AbC123");
    });

    it("rejects a part plan that does not match the file", () => {
        for (const bad of [
            { total_parts: 0 },
            { total_parts: 999 },           // far more parts than a 25-byte file has
            { total_parts: 2 },
            { total_parts: 4 },
            { total_parts: 3.5 },
            { total_parts: -3 },
            { total_parts: "3" as unknown as number },
            { part_size: 0, total_parts: 0 },
            { part_size: -10 },
            { part_size: 2.5, total_parts: 10 },
            { part_size: "10" as unknown as number },
            { part_size: null as unknown as number },
            { part_size: 25, total_parts: 3 },
        ] as Partial<ResumableInfo>[]) {
            plant("upl_9", bad);
            expect(load(), JSON.stringify(bad)).toBeNull();
        }
    });

    it("accepts the plans the server makes, including one part for a small or empty file", () => {
        plant("upl_9", { part_size: 25, total_parts: 1 });
        expect(load()).not.toBeNull();
        plant("upl_9", { part_size: 100, total_parts: 1 });
        expect(load()).not.toBeNull();

        // A zero-byte file under forced multipart is planned as ONE part
        // (apps/api lib/upload/part-size.ts: max(1, ceil(size / partSize))).
        writeFileSync(filePath, "");
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(makeSidecar(filePath, "upl_9", 0, { ...resumable("upl_9"), total_parts: 1 }, DEST)));
        expect(loadUploadSession(filePath, 0, API_BASE, DEST)).not.toBeNull();
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(makeSidecar(filePath, "upl_9", 0, { ...resumable("upl_9"), total_parts: 0 }, DEST)));
        expect(loadUploadSession(filePath, 0, API_BASE, DEST)).toBeNull();
    });

    it("resolves the absolute form against the configured API base, not a fixed host", () => {
        const base = "http://localhost:4321";
        const abs = (tail: string) => `${base}/api/upload/upl_9/${tail}`;
        plant("upl_9", { part_upload_url: abs("part"), complete_url: abs("complete"), status_url: abs("status") });
        expect(loadUploadSession(filePath, SIZE, base, DEST)?.session_id).toBe("upl_9");
        expect(loadUploadSession(filePath, SIZE, `${base}/`, DEST)?.session_id).toBe("upl_9");
        expect(loadUploadSession(filePath, SIZE, API_BASE, DEST)).toBeNull();
    });
});

describe("sync upload: a resumed session the server does not know", () => {
    it("drops the sidecar and starts over instead of failing on it every run", async () => {
        // A session someone else opened, planted beside the file: well formed,
        // right workspace, but the server answers 404 to this account.
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_1_Theirs", SIZE, resumable("upl_ws_1_Theirs"), DEST));
        const calls: string[] = [];
        let inits = 0;
        const reply = (data: unknown) => ({ ok: true, status: 200, headers: new Headers(), data });
        const client = {
            apiBase: API_BASE,
            async get(path: string) {
                calls.push(`GET ${path}`);
                if (path.includes("upl_ws_1_Theirs")) throw new ApiError("Upload session not found", 404);
                return { ok: true, session_id: path.split("/")[3], size_bytes: SIZE, part_size: 10, total_parts: 3, uploaded_parts: [] };
            },
            awayFor: () => 0,
            async request(path: string, init: { method?: string }) {
                // The small test file stands for a large one: this server
                // does not take it in one request.
                if (path.startsWith("/api/upload/file?")) return { ok: false, status: 404, headers: new Headers(), data: {} };
                calls.push(`${init.method} ${path}`);
                if (path === "/api/upload/init") {
                    const id = `upl_ws_1_Fresh${++inits}`;
                    return reply({ ok: true, session_id: id, upload_url: `/api/upload/${id}`, resumable: resumable(id) });
                }
                if (path.endsWith("/complete")) return reply({ ok: true, file: { id: "file_1", name: "big.bin", size_bytes: SIZE, version: 1, created_at: 5 } });
                return reply({ ok: true, part_number: Number(path.split("/").pop()), etag: "t" });
            },
        };

        const res = await new SyncRemote(client as never, "ws_1").uploadViaInit(filePath, DEST.file_name, SIZE, "application/octet-stream", DEST.folder_id, DEST.file_id);

        expect(res.fileId).toBe("file_1");
        expect(calls.filter(c => c.includes("upl_ws_1_Theirs"))).toEqual(["GET /api/upload/upl_ws_1_Theirs/status"]);
        expect(calls.at(-1)).toBe("POST /api/upload/upl_ws_1_Fresh1/complete");
    });
});

describe("uploadMultipart checks the server's record before sending bytes", () => {
    function statusClient(status: Record<string, unknown>) {
        const calls: string[] = [];
        const client = {
            async get(path: string) {
                calls.push(`GET ${path}`);
                return { ok: true, status: "uploading", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: 0, uploaded_parts: [], has_multipart: true, ...status };
            },
            async request(path: string, init: { method?: string }) {
                calls.push(`${init.method} ${path}`);
                const n = Number(path.split("/").pop());
                return { ok: true, status: 200, headers: new Headers(), data: { ok: true, part_number: n, etag: `t${n}`, file: { id: "file_1", name: "payload.bin", size_bytes: SIZE, version: 1 } } };
            },
        };
        return { client, calls };
    }
    const run = (client: unknown) => uploadMultipart({
        client: client as never, filePath, size: SIZE, sessionId: "upl_1", resumable: resumable(), concurrency: 1, bar: null,
    });

    it("stops with nothing sent when the status is for another session", async () => {
        const { client, calls } = statusClient({ session_id: "upl_other" });
        await expect(run(client)).rejects.toBeInstanceOf(UploadSessionMismatchError);
        expect(calls).toEqual(["GET /api/upload/upl_1/status"]);
    });

    it("stops with nothing sent when the server's size or part plan differs", async () => {
        for (const status of [{ size_bytes: SIZE + 1 }, { part_size: 5 }, { total_parts: 5 }]) {
            const { client, calls } = statusClient({ session_id: "upl_1", ...status });
            await expect(run(client), JSON.stringify(status)).rejects.toBeInstanceOf(UploadSessionMismatchError);
            expect(calls).toHaveLength(1);
        }
    });

    it("uploads when the status agrees, and when an older server omits the fields", async () => {
        const agree = statusClient({ session_id: "upl_1" });
        await run(agree.client);
        expect(agree.calls.filter(c => c.startsWith("PUT"))).toHaveLength(3);
        expect(agree.calls.at(-1)).toBe("POST /api/upload/upl_1/complete");

        const older = statusClient({ size_bytes: undefined, part_size: null, total_parts: null });
        await run(older.client);
        expect(older.calls.at(-1)).toBe("POST /api/upload/upl_1/complete");
    });
});

describe("sync upload falls back to a fresh session", () => {
    /** A DosyaClient stand-in for SyncRemote: one resumable session per init, and a status the test picks. */
    function apiClient(statusFor: (sessionId: string) => Record<string, unknown>) {
        const calls: string[] = [];
        let inits = 0;
        const reply = (data: unknown) => ({ ok: true, status: 200, headers: new Headers(), data });
        const client = {
            apiBase: API_BASE,
            async get(path: string) {
                calls.push(`GET ${path}`);
                const id = path.split("/")[3];
                return { ok: true, status: "uploading", bytes_uploaded: 0, uploaded_parts: [], has_multipart: true, ...statusFor(id) };
            },
            awayFor: () => 0,
            async request(path: string, init: { method?: string }) {
                // The small test file stands for a large one: this server
                // does not take it in one request.
                if (path.startsWith("/api/upload/file?")) return { ok: false, status: 404, headers: new Headers(), data: {} };
                calls.push(`${init.method} ${path}`);
                if (path === "/api/upload/init") {
                    const id = `upl_ws_1_Fresh${++inits}`;
                    return reply({ ok: true, session_id: id, upload_url: `/api/upload/${id}`, resumable: resumable(id) });
                }
                if (path.endsWith("/complete")) return reply({ ok: true, file: { id: "file_1", name: "big.bin", size_bytes: SIZE, version: 1, created_at: 5 } });
                const n = Number(path.split("/").pop());
                return reply({ ok: true, part_number: n, etag: `t${n}` });
            },
        };
        return { client, calls, remote: new SyncRemote(client as never, "ws_1") };
    }
    const good = (id: string) => ({ session_id: id, size_bytes: SIZE, part_size: 10, total_parts: 3 });
    const upload = (remote: SyncRemote) => remote.uploadViaInit(filePath, DEST.file_name, SIZE, "application/octet-stream", DEST.folder_id, DEST.file_id);

    it("ignores a planted sidecar: no request reaches the planted path", async () => {
        const planted = { ...resumable("upl_x"), total_parts: 0, complete_url: "/api/shares/lnk_VICTIM/revoke" };
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(makeSidecar(filePath, "upl_x", SIZE, planted, DEST)));
        const { remote, calls } = apiClient(good);

        const res = await upload(remote);

        expect(res.fileId).toBe("file_1");
        expect(calls.some(c => c.includes("/api/shares/"))).toBe(false);
        expect(calls.some(c => c.includes("upl_x"))).toBe(false);
        expect(calls[0]).toBe("POST /api/upload/init");
        expect(calls.filter(c => c.startsWith("PUT /api/upload/upl_ws_1_Fresh1/part/"))).toHaveLength(3);
        expect(calls.at(-1)).toBe("POST /api/upload/upl_ws_1_Fresh1/complete");
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
    });

    it("resumes a legitimate sidecar without opening a new session", async () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_1_Mine", SIZE, resumable("upl_ws_1_Mine"), DEST));
        const { remote, calls } = apiClient(id => ({ ...good(id), uploaded_parts: [1, 2] }));

        await upload(remote);

        expect(calls).toEqual([
            "GET /api/upload/upl_ws_1_Mine/status",
            "PUT /api/upload/upl_ws_1_Mine/part/3",
            "POST /api/upload/upl_ws_1_Mine/complete",
        ]);
    });

    it("drops a well-formed sidecar the server says is for a different upload, and starts over", async () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_1_Stale", SIZE, resumable("upl_ws_1_Stale"), DEST));
        // The server's record of that session is for a file of another size.
        const { remote, calls } = apiClient(id => id === "upl_ws_1_Stale" ? { ...good(id), size_bytes: 9999 } : good(id));

        const res = await upload(remote);

        expect(res.fileId).toBe("file_1");
        // Nothing but the status read ever went to the stale session.
        expect(calls.filter(c => c.includes("upl_ws_1_Stale"))).toEqual(["GET /api/upload/upl_ws_1_Stale/status"]);
        expect(calls.at(-1)).toBe("POST /api/upload/upl_ws_1_Fresh1/complete");
    });
});

describe("a session that the server has ended for good", () => {
    const GONE = { ok: false, status: 404, data: { error: "Upload session is no longer available - start the upload again", code: "upload_session_gone" } };
    const BUSY = { ok: false, status: 503, data: { error: "Storage is busy, try again" } };
    const DEAD = "upl_ws_1_Dead";
    const sidecar = () => loadUploadSession(filePath, SIZE, API_BASE, DEST);

    /** All parts of the dead session are listed as stored; `refusals` answer its completions and those of the fresh ones, in order. */
    function server(refusals: { ok: boolean; status: number; data: unknown }[]) {
        const calls: string[] = [];
        let inits = 0;
        const reply = (data: unknown) => ({ ok: true, status: 200, headers: new Headers(), data });
        const client = {
            apiBase: API_BASE,
            async get(path: string) {
                calls.push(`GET ${path}`);
                const id = path.split("/")[3];
                const parts = id === DEAD ? [1, 2, 3] : [];
                return { ok: true, session_id: id, status: id === DEAD ? "failed" : "pending", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: parts.length ? SIZE : 0, uploaded_parts: parts };
            },
            awayFor: () => 0,
            async request(path: string, init: { method?: string }) {
                if (path.startsWith("/api/upload/file?")) return { ok: false, status: 404, headers: new Headers(), data: {} };
                calls.push(`${init.method} ${path}`);
                if (path === "/api/upload/init") {
                    const id = `upl_ws_1_Fresh${++inits}`;
                    return reply({ ok: true, session_id: id, upload_url: `/api/upload/${id}`, resumable: resumable(id) });
                }
                if (path.endsWith("/complete")) {
                    const refusal = refusals.shift();
                    if (refusal) return { ...refusal, headers: new Headers() };
                    return reply({ ok: true, file: { id: "file_1", name: "big.bin", size_bytes: SIZE, version: 1, created_at: 5 } });
                }
                return reply({ ok: true, part_number: Number(path.split("/").pop()), etag: "t" });
            },
        };
        const init = async () => (await client.request("/api/upload/init", { method: "POST" })).data as SessionInit;
        return { client, calls, init };
    }
    type Server = ReturnType<typeof server>;

    const ways: [string, (s: Server) => Promise<unknown>][] = [
        ["dosya upload", ({ client, init }) => runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST, init, multipart: { concurrency: 1 },
        })],
        ["dosya sync", ({ client }) => new SyncRemote(client as never, "ws_1")
            .uploadViaInit(filePath, DEST.file_name, SIZE, "application/octet-stream", DEST.folder_id, DEST.file_id)],
    ];
    for (const [name, upload] of ways) {
        const resumeDead = () => saveUploadSession(filePath, makeSidecar(filePath, DEAD, SIZE, resumable(DEAD), DEST));

        it(`${name}: sends the file as a new upload in the same run`, async () => {
            resumeDead();
            const s = server([GONE]);
            await upload(s);
            expect(s.calls.slice(0, 3)).toEqual([`GET /api/upload/${DEAD}/status`, `POST /api/upload/${DEAD}/complete`, "POST /api/upload/init"]);
            expect(s.calls.filter(c => c.startsWith("PUT /api/upload/upl_ws_1_Fresh1/part/"))).toHaveLength(3);
            expect(s.calls.at(-1)).toBe("POST /api/upload/upl_ws_1_Fresh1/complete");
            expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
        });

        it(`${name}: starts over once, and leaves no resume file of a dead session behind`, async () => {
            resumeDead();
            const s = server([GONE, GONE]);
            await expect(upload(s)).rejects.toThrow("no longer available");
            expect(s.calls.filter(c => c === "POST /api/upload/init")).toHaveLength(1);
            expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
        });

        it(`${name}: keeps the session when the server is only busy`, async () => {
            resumeDead();
            const s = server([BUSY]);
            await expect(upload(s)).rejects.toThrow("busy");
            expect(s.calls).not.toContain("POST /api/upload/init");
            expect(sidecar()?.session_id).toBe(DEAD);
        });
    }
});

// Bug report 2026-12-05, issue 10: `upload -r` uploaded leftover sidecars.
describe("isUploadSidecarName", () => {
    it("matches the sidecar and its temp file", () => {
        expect(isUploadSidecarName("big.bin.dosya-upload")).toBe(true);
        expect(isUploadSidecarName("big.bin.dosya-upload.4242.tmp")).toBe(true);
    });

    it("does not match ordinary files", () => {
        expect(isUploadSidecarName("big.bin")).toBe(false);
        expect(isUploadSidecarName("notes-dosya-upload.txt")).toBe(false);
        expect(isUploadSidecarName("big.bin.dosya-upload.tmp")).toBe(false);
    });
});
