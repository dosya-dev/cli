/**
 * Two upload-recovery cases:
 * - only the change time moves during a multipart upload (an extended
 *   attribute or a permission change, no byte touched): the file is read
 *   again and the upload completes when its bytes are the ones sent; a
 *   same-size rewrite with the modification time put back still stops it;
 * - a resume file the CLI cannot continue (written by an older version, or
 *   for other file contents) has its server session aborted, best effort,
 *   and an older version's file gets one short notice.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, existsSync, chmodSync, utimesSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import {
    uploadMultipart, runResumableUpload, saveUploadSession, makeSidecar, loadUploadSession,
    FileChangedDuringUploadError, fileIdentity, isChangeTimeOnly, hashFileParts, SHA256_HEADER,
    type ResumableInfo, type UploadDestination, type DiscardedUploadSession,
} from "../../src/multipart";

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

let dir: string;
let filePath: string;
const SIZE = 25;
const DEST: UploadDestination = { workspace_id: "ws_t", folder_id: null, file_id: null, file_name: "payload.bin" };

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-ctime-"));
    filePath = join(dir, "payload.bin");
    writeFileSync(filePath, "a".repeat(SIZE));
    // Whole seconds, so a test can put this exact modification time back.
    utimesSync(filePath, 1_700_000_000, 1_700_000_000);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const resumable = (id: string): ResumableInfo => ({
    part_size: 10, total_parts: 3,
    part_upload_url: `/api/upload/${id}/part`,
    complete_url: `/api/upload/${id}/complete`,
    status_url: `/api/upload/${id}/status`,
});

function fakeClient(opts: { onPart?: (n: number) => void; uploadedParts?: number[] } = {}) {
    const calls: { method: string; path: string; headers: Record<string, string> }[] = [];
    const client = {
        apiBase: "https://api.dosya.dev",
        async get(path: string) {
            calls.push({ method: "GET", path, headers: {} });
            const parts = opts.uploadedParts ?? [];
            return { ok: true, status: "uploading", size_bytes: SIZE, part_size: 10, total_parts: 3, bytes_uploaded: parts.length * 10, uploaded_parts: parts, has_multipart: parts.length > 0 };
        },
        async request(path: string, init: { method?: string; headers?: Record<string, string> }) {
            calls.push({ method: init.method ?? "GET", path, headers: init.headers ?? {} });
            if (path.endsWith("/complete")) {
                return { ok: true, status: 200, headers: new Headers(), data: { ok: true, file: { id: "file_1", name: "payload.bin", size_bytes: SIZE, version: 1 } } };
            }
            if (init.method === "DELETE") return { ok: true, status: 200, headers: new Headers(), data: { ok: true } };
            const n = Number(path.split("/").pop());
            opts.onPart?.(n);
            return { ok: true, status: 201, headers: new Headers(), data: { ok: true, part_number: n, etag: `t${n}` } };
        },
    };
    return { client, calls };
}

/** Change only the change time: a permission flip and back, no byte written. */
function touchMetadata(p: string): void {
    chmodSync(p, 0o600);
    chmodSync(p, 0o644);
}

describe("change time only", () => {
    it("isChangeTimeOnly sees a permission change as change-time-only", async () => {
        const a = fileIdentity(filePath);
        await Bun.sleep(5);
        touchMetadata(filePath);
        const b = fileIdentity(filePath);
        expect(isChangeTimeOnly(a, b)).toBe(true);
        expect(isChangeTimeOnly(a, a)).toBe(false);
        expect(isChangeTimeOnly(a, { ...b, size: b.size + 1 })).toBe(false);
        expect(isChangeTimeOnly(a, { ...b, mtimeNs: "1" })).toBe(false);
    });

    it("hashFileParts hashes the whole file and the asked-for parts", async () => {
        writeFileSync(filePath, "0123456789abcdefghijKLMNO");
        const r = await hashFileParts(filePath, SIZE, 10, new Set([1, 3]));
        expect(r.whole).toBe(sha("0123456789abcdefghijKLMNO"));
        expect(r.parts.get(1)).toBe(sha("0123456789"));
        expect(r.parts.get(3)).toBe(sha("KLMNO"));
        expect(r.parts.has(2)).toBe(false);
    });

    it("an upload whose file only had its metadata changed completes", async () => {
        const { client, calls } = fakeClient({ onPart: n => { if (n === 1) touchMetadata(filePath); } });
        const file = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 1, bar: null,
        });
        expect(file.id).toBe("file_1");
        const complete = calls.find(c => c.path.endsWith("/complete"))!;
        expect(complete.headers[SHA256_HEADER]).toBe(sha("a".repeat(SIZE)));
        expect(calls.some(c => c.method === "DELETE")).toBe(false);
    });

    it("a same-size rewrite with the exact modification time put back still stops the upload", async () => {
        const { client, calls } = fakeClient({
            onPart: n => {
                if (n === 2) { writeFileSync(filePath, "c".repeat(SIZE)); utimesSync(filePath, 1_700_000_000, 1_700_000_000); }
            },
        });
        const err = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 1, bar: null,
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(err.message).toContain("contents changed");
        expect(calls.some(c => c.path.endsWith("/complete"))).toBe(false);
        expect(calls.some(c => c.method === "DELETE" && c.path === "/api/upload/upl_ws_t_1")).toBe(true);
    });

    it("parts stored by an earlier run cannot be re-checked, so a metadata change still stops a resumed upload", async () => {
        const { client, calls } = fakeClient({ uploadedParts: [1], onPart: n => { if (n === 2) touchMetadata(filePath); } });
        const err = await uploadMultipart({
            client: client as never, filePath, size: SIZE, sessionId: "upl_ws_t_1", resumable: resumable("upl_ws_t_1"), concurrency: 1, bar: null,
        }).catch(e => e);
        expect(err).toBeInstanceOf(FileChangedDuringUploadError);
        expect(calls.some(c => c.path.endsWith("/complete"))).toBe(false);
    });
});

describe("a resume file the CLI cannot continue", () => {
    /** A resume file as an older CLI wrote it: no change time, no inode. */
    function plantOlderSidecar(sessionId = "upl_ws_t_old"): void {
        const sc = makeSidecar(filePath, sessionId, SIZE, resumable(sessionId), DEST) as unknown as Record<string, unknown>;
        delete sc.ctime_ns;
        delete sc.ino;
        saveUploadSession(filePath, sc as never);
    }

    async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
        const orig = console.error;
        const lines: string[] = [];
        console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
        try {
            return { result: await fn(), stderr: lines.join("\n") };
        } finally {
            console.error = orig;
        }
    }

    it("loadUploadSession reports the discarded session and why", () => {
        plantOlderSidecar();
        const seen: DiscardedUploadSession[] = [];
        expect(loadUploadSession(filePath, SIZE, "https://api.dosya.dev", DEST, d => seen.push(d))).toBeNull();
        expect(seen).toEqual([{ sessionId: "upl_ws_t_old", reason: "older-cli" }]);
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
    });

    it("an older version's resume file: its session is aborted, one notice, and the upload starts over", async () => {
        plantOlderSidecar();
        const { client, calls } = fakeClient();
        let inits = 0;
        const { result, stderr } = await captureStderr(() => runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST,
            init: async () => { inits++; return { session_id: "upl_ws_t_new", upload_url: "/api/upload/upl_ws_t_new", resumable: resumable("upl_ws_t_new") }; },
            multipart: { concurrency: 1 },
        }));
        expect("file" in result).toBe(true);
        expect(inits).toBe(1);
        const del = calls.filter(c => c.method === "DELETE");
        expect(del.map(c => c.path)).toEqual(["/api/upload/upl_ws_t_old"]);
        // The abort comes before the new session's first part.
        expect(calls.findIndex(c => c.method === "DELETE")).toBeLessThan(calls.findIndex(c => c.method === "PUT"));
        expect(calls.some(c => c.path.startsWith("/api/upload/upl_ws_t_old/"))).toBe(false);
        expect(stderr).toContain("older version of the dosya CLI");
        expect(stderr.split("\n").filter(l => l.includes("older version")).length).toBe(1);
        expect(existsSync(`${filePath}.dosya-upload`)).toBe(false);
    });

    it("a failed abort does not stop the upload", async () => {
        plantOlderSidecar();
        const { client } = fakeClient();
        const request = client.request.bind(client);
        client.request = async (path: string, init: { method?: string; headers?: Record<string, string> }) => {
            if (init.method === "DELETE") throw new Error("network down");
            return request(path, init);
        };
        const { result } = await captureStderr(() => runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST,
            init: async () => ({ session_id: "upl_ws_t_new", upload_url: "/api/upload/upl_ws_t_new", resumable: resumable("upl_ws_t_new") }),
            multipart: { concurrency: 1 },
        }));
        expect("file" in result).toBe(true);
    });

    it("a malformed session id is never put in a URL", async () => {
        plantOlderSidecar();
        const sc = JSON.parse(await Bun.file(`${filePath}.dosya-upload`).text());
        sc.session_id = "../../api/files/file_x";
        writeFileSync(`${filePath}.dosya-upload`, JSON.stringify(sc));
        const { client, calls } = fakeClient();
        await captureStderr(() => runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST,
            init: async () => ({ session_id: "upl_ws_t_new", upload_url: "/api/upload/upl_ws_t_new", resumable: resumable("upl_ws_t_new") }),
            multipart: { concurrency: 1 },
        }));
        expect(calls.filter(c => c.method === "DELETE")).toEqual([]);
    });

    it("a current resume file for other file contents: its session is aborted quietly", async () => {
        saveUploadSession(filePath, makeSidecar(filePath, "upl_ws_t_prev", SIZE, resumable("upl_ws_t_prev"), DEST));
        await Bun.sleep(5);
        writeFileSync(filePath, "b".repeat(SIZE));
        const { client, calls } = fakeClient();
        const { stderr } = await captureStderr(() => runResumableUpload({
            client: client as never, filePath, size: SIZE, dest: DEST,
            init: async () => ({ session_id: "upl_ws_t_new", upload_url: "/api/upload/upl_ws_t_new", resumable: resumable("upl_ws_t_new") }),
            multipart: { concurrency: 1 },
        }));
        expect(calls.filter(c => c.method === "DELETE").map(c => c.path)).toEqual(["/api/upload/upl_ws_t_prev"]);
        expect(stderr).not.toContain("older version");
    });
});
