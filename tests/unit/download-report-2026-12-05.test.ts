/**
 * Bug report 2026-12-05 (CLI 1.1.8), download side, against a local mock.
 *
 * M1: a failed `download --force` over an existing file left it as zeros.
 * M3: a download that failed the integrity check left the corrupt bytes at
 *     the destination, and the previous file was gone.
 * M2: a fixed total deadline failed slow downloads that were still receiving
 *     data. Downloads now fail only when no data arrives for a while.
 * Issue 8: `download -r <folder> -o ./new-folder` refused every file as an
 *     unsafe path when the folder did not exist yet.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { createHash } from "crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { StallTimer, StallError } from "../../src/stall";

const SMALL = Buffer.from("the real file content, version 2");
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

type ObjectMode = "ok" | "http500" | "corrupt" | "trickle" | "stall";
let objectMode: ObjectMode = "ok";
let server: ReturnType<typeof Bun.serve>;

function trickle(chunks: number, everyMs: number, thenStall = false): ReadableStream<Uint8Array> {
    let sent = 0;
    return new ReadableStream({
        async pull(controller) {
            if (sent >= chunks) {
                if (thenStall) { await new Promise(() => {}); }
                controller.close();
                return;
            }
            await Bun.sleep(everyMs);
            controller.enqueue(SMALL.subarray(sent * 4, Math.min(SMALL.length, (sent + 1) * 4)));
            sent++;
        },
    });
}

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        idleTimeout: 30,
        fetch(req) {
            const url = new URL(req.url);
            const base = `http://localhost:${server.port}`;
            if (url.pathname === "/api/files/file_s") {
                return Response.json({ ok: true, file: { id: "file_s", name: "doc.txt", size_bytes: SMALL.length, mime_type: "text/plain", current_version: 2 } });
            }
            if (url.pathname === "/api/files/file_s/download") {
                return new Response(null, { status: 302, headers: { Location: `${base}/object` } });
            }
            if (url.pathname === "/object") {
                const headers = { "Content-Type": "text/plain", ETag: `"${md5(SMALL)}"` };
                switch (objectMode) {
                    case "http500": return new Response("boom", { status: 500 });
                    case "corrupt": return new Response(Buffer.alloc(SMALL.length, "X"), { headers });
                    case "trickle": return new Response(trickle(Math.ceil(SMALL.length / 4), 120), { headers: { ...headers, "Content-Length": String(SMALL.length) } });
                    case "stall": return new Response(trickle(2, 50, true), { headers: { ...headers, "Content-Length": String(SMALL.length) } });
                    default: return new Response(SMALL, { headers });
                }
            }
            if (url.pathname === "/api/sync/snapshot") {
                return Response.json({
                    ok: true,
                    files: [
                        { id: "file_a", name: "a.txt", size_bytes: 1, mime_type: null, folder_id: "fld_r", updated_at: 1, current_version: 1 },
                        { id: "file_b", name: "b.txt", size_bytes: 1, mime_type: null, folder_id: "fld_sub", updated_at: 1, current_version: 1 },
                    ],
                    folders: [{ id: "fld_sub", name: "sub", parent_id: "fld_r" }],
                    nextCursor: null, hasMore: false,
                });
            }
            if (url.pathname === "/api/sync/download-manifest") {
                return Response.json({
                    ok: true,
                    downloads: [
                        { fileId: "file_a", url: `${base}/content/a`, name: "a.txt", size: 1 },
                        { fileId: "file_b", url: `${base}/content/b`, name: "b.txt", size: 1 },
                    ],
                });
            }
            if (url.pathname === "/content/a") return new Response("A");
            if (url.pathname === "/content/b") return new Response("B");
            // The resolver looks the folder up by id for `download -r fld_r`.
            if (url.pathname === "/api/folders/fld_r") return Response.json({ ok: true, folder: { id: "fld_r", name: "reports", workspace_id: "ws_t", parent_id: null } });
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => server.stop(true));

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-dl-1205-"));
    objectMode = "ok";
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function env(extra: Record<string, string> = {}) {
    return { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test", XDG_CONFIG_HOME: dir, ...extra };
}

describe("a failed or corrupt download never replaces the existing file (M1, M3)", () => {
    it("keeps the existing file when the transfer fails (M1)", async () => {
        const out = join(dir, "doc.txt");
        writeFileSync(out, "precious local data");
        objectMode = "http500";

        const { exitCode } = await runCli(["download", "file_s", "-o", out, "--force", "--json"], env());
        expect(exitCode).not.toBe(0);
        expect(readFileSync(out, "utf8")).toBe("precious local data");
    }, 30_000);

    it("keeps the existing file, and discards the bytes, when the integrity check fails (M3)", async () => {
        const out = join(dir, "doc.txt");
        writeFileSync(out, "precious local data");
        objectMode = "corrupt";

        const { exitCode, stdout, stderr } = await runCli(["download", "file_s", "-o", out, "--force"], env());
        expect(exitCode).not.toBe(0);
        expect(stdout + stderr).toContain("Integrity check failed");
        expect(stdout + stderr).toContain("left unchanged");
        expect(readFileSync(out, "utf8")).toBe("precious local data");
        expect(readdirSync(dir).filter(n => n.includes("dosya-part"))).toEqual([]);
    }, 30_000);

    it("replaces the file once the new download is complete and verified", async () => {
        const out = join(dir, "doc.txt");
        writeFileSync(out, "old");

        const { exitCode, stdout } = await runCli(["download", "file_s", "-o", out, "--force", "--json"], env());
        expect(exitCode).toBe(0);
        expect(JSON.parse(stdout).verified).toBe(true);
        expect(readFileSync(out)).toEqual(SMALL);
        expect(readdirSync(dir).filter(n => n.includes("dosya-part") || n.includes("dosya-download"))).toEqual([]);
    }, 30_000);
});

describe("slow downloads are not failed while data keeps arriving (M2)", () => {
    it("completes a download that takes far longer than the stall timeout", async () => {
        objectMode = "trickle"; // ~1 s in total, a chunk every 120 ms
        const out = join(dir, "doc.txt");
        const { exitCode } = await runCli(["download", "file_s", "-o", out, "--json"], env({ DOSYA_STALL_TIMEOUT_MS: "400" }));
        expect(exitCode).toBe(0);
        expect(readFileSync(out)).toEqual(SMALL);
    }, 30_000);

    it("fails a download that stops receiving data, and writes nothing", async () => {
        objectMode = "stall";
        const out = join(dir, "doc.txt");
        const { exitCode, stdout, stderr } = await runCli(["download", "file_s", "-o", out], env({ DOSYA_STALL_TIMEOUT_MS: "400" }));
        expect(exitCode).not.toBe(0);
        expect(stdout + stderr).toContain("stalled");
        expect(existsSync(out)).toBe(false);
    }, 30_000);
});

describe("StallTimer", () => {
    it("does not fire while it keeps being touched", async () => {
        const t = new StallTimer(150);
        for (let i = 0; i < 6; i++) { await Bun.sleep(50); t.touch(); }
        expect(t.signal.aborted).toBe(false);
        t.clear();
    });

    it("fires with a StallError once nothing arrives", async () => {
        const t = new StallTimer(60);
        await Bun.sleep(150);
        expect(t.signal.aborted).toBe(true);
        expect(t.signal.reason).toBeInstanceOf(StallError);
    });

    it("follows the parent signal and stops after clear()", async () => {
        const parent = new AbortController();
        const t = new StallTimer(10_000, parent.signal);
        parent.abort(new Error("cancelled"));
        expect(t.signal.aborted).toBe(true);
        const t2 = new StallTimer(40);
        t2.clear();
        await Bun.sleep(100);
        expect(t2.signal.aborted).toBe(false);
    });
});

describe("download -r into a folder that does not exist yet (issue 8)", () => {
    it("creates the folder and downloads every file", async () => {
        const target = join(dir, "new-folder", "nested");
        const { exitCode, stdout } = await runCli(["download", "-r", "fld_r", "-w", "ws_t", "-o", target, "--json"], env());
        const out = JSON.parse(stdout);
        expect(out.failures).toEqual([]);
        expect(out.downloaded).toBe(2);
        expect(exitCode).toBe(0);
        expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("A");
        expect(readFileSync(join(target, "sub", "b.txt"), "utf8")).toBe("B");
    }, 30_000);
});
