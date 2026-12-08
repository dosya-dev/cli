import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { createHash } from "crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { EtagGuard, ContentChangedError, staleResumeReason } from "../../src/commands/download";

/**
 * Bug bounty: a resumed parallel download matched its sidecar on file id and
 * size only. The ETag probe ran only for fresh downloads, so on resume the
 * origin ETag stayed null, final verification silently skipped, and range
 * ETags were never compared. If the file got a same-size new version between
 * runs, the output was half version 1 and half version 2, and the CLI exited 0
 * with ok:true.
 *
 * This is the reporter's loopback repro, made deterministic: instead of
 * interrupting a live process we write the sidecar + partial file the first
 * run would have left behind.
 */

const SIZE = 10 * 1024 * 1024;
const HALF = SIZE / 2;
const V1 = Buffer.alloc(SIZE, "A");
const V2 = Buffer.alloc(SIZE, "B");
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

type Mode = "normal" | "no-etag" | "flip-after-probe";

let server: ReturnType<typeof Bun.serve>;
let version = 1;
let mode: Mode = "normal";
let ranges: string[] = [];
let dir: string;
let output: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/api/files/file_demo") {
                return Response.json({
                    ok: true,
                    file: { id: "file_demo", name: "shared.bin", size_bytes: SIZE, mime_type: "application/octet-stream", current_version: version },
                });
            }
            if (url.pathname === "/api/files/file_demo/download") {
                return new Response(null, { status: 302, headers: { Location: `http://localhost:${server.port}/object?v=${version}` } });
            }
            if (url.pathname === "/object") {
                const range = req.headers.get("range") ?? "";
                const m = /^bytes=(\d+)-(\d+)$/.exec(range);
                if (!m) return new Response("range required", { status: 400 });
                const start = Number(m[1]);
                const end = Number(m[2]);
                ranges.push(range);
                const isProbe = start === 0 && end === 0;
                const bytes = mode === "flip-after-probe" ? (isProbe ? V1 : V2) : version === 1 ? V1 : V2;
                const headers: Record<string, string> = {
                    "Content-Type": "application/octet-stream",
                    "Content-Range": `bytes ${start}-${end}/${SIZE}`,
                };
                if (mode !== "no-etag") headers.ETag = `"${md5(bytes)}"`;
                return new Response(bytes.subarray(start, end + 1), { status: 206, headers });
            }
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => {
    server.stop(true);
});

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-dl-resume-"));
    output = join(dir, "shared.bin");
    version = 1;
    mode = "normal";
    ranges = [];
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/**
 * What an interrupted 2-connection run of version 1 leaves on disk. The bytes
 * live in the part file; the destination itself is only written once the
 * download is complete and verified.
 */
function leavePartialV1(extra: { etag?: string | null; version?: number | null } = {}) {
    const partial = Buffer.alloc(SIZE, 0);
    V1.copy(partial, 0, 0, HALF);
    writeFileSync(`${output}.dosya-part`, partial);
    writeFileSync(`${output}.dosya-download`, JSON.stringify({
        fileId: "file_demo",
        totalSize: SIZE,
        outputPath: output,
        connections: 2,
        segments: [
            { index: 0, start: 0, end: HALF - 1, bytesWritten: HALF, done: true },
            { index: 1, start: HALF, end: SIZE - 1, bytesWritten: 0, done: false },
        ],
        ...extra,
    }));
}

function run() {
    return runCli(
        ["download", "file_demo", "-o", output, "--json", "-c", "2"],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test", XDG_CONFIG_HOME: dir },
    );
}

describe("resumed download never mixes file versions", () => {
    it("restarts a legacy sidecar (no ETag) instead of stitching in the new version", async () => {
        leavePartialV1();
        version = 2;

        const { stdout, exitCode } = await run();
        expect(exitCode).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.ok).toBe(true);
        expect(out.verified).toBe(true);
        expect(md5(readFileSync(output))).toBe(md5(V2));
        // The first half was fetched again, from version 2.
        expect(ranges).toContain(`bytes=0-${HALF - 1}`);
        expect(existsSync(`${output}.dosya-download`)).toBe(false);
    }, 30_000);

    it("restarts when the recorded ETag no longer matches the origin", async () => {
        leavePartialV1({ etag: md5(V1), version: 1 });
        version = 2;

        const { stdout, exitCode } = await run();
        expect(exitCode).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.verified).toBe(true);
        expect(md5(readFileSync(output))).toBe(md5(V2));
        expect(ranges).toContain(`bytes=0-${HALF - 1}`);
    }, 30_000);

    it("still resumes, fetching only the missing range, when the ETag matches", async () => {
        leavePartialV1({ etag: md5(V1), version: 1 });

        const { stdout, exitCode } = await run();
        expect(exitCode).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.ok).toBe(true);
        expect(out.verified).toBe(true);
        expect(md5(readFileSync(output))).toBe(md5(V1));
        expect(ranges).toEqual(["bytes=0-0", `bytes=${HALF}-${SIZE - 1}`]);
    }, 30_000);

    it("fails, and keeps nothing, when a range comes back with a different ETag", async () => {
        mode = "flip-after-probe";

        const { stdout, stderr, exitCode } = await run();
        expect(exitCode).not.toBe(0);
        expect(stdout).not.toContain("\"ok\":true");
        expect(stdout + stderr).toContain("changed on the server");
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.dosya-download`)).toBe(false);
    }, 30_000);

    it("never claims verified when the origin gives no ETag", async () => {
        mode = "no-etag";

        const { stdout, exitCode } = await run();
        expect(exitCode).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.ok).toBe(true);
        expect(out.verified).toBe(false);
        expect(md5(readFileSync(output))).toBe(md5(V1));
    }, 30_000);
});

describe("staleResumeReason", () => {
    it("rejects state with no recorded ETag", () => {
        expect(staleResumeReason({}, "abc", 1)).not.toBeNull();
        expect(staleResumeReason({ etag: null }, "abc", 1)).not.toBeNull();
    });
    it("rejects when the origin gives no ETag", () => {
        expect(staleResumeReason({ etag: "abc" }, null, 1)).not.toBeNull();
    });
    it("rejects a different ETag", () => {
        expect(staleResumeReason({ etag: "abc" }, "def", 1)).not.toBeNull();
    });
    it("rejects a different version even with the same ETag", () => {
        expect(staleResumeReason({ etag: "abc", version: 1 }, "abc", 2)).not.toBeNull();
    });
    it("accepts a matching ETag and version", () => {
        expect(staleResumeReason({ etag: "abc", version: 3 }, "abc", 3)).toBeNull();
        expect(staleResumeReason({ etag: "abc" }, "abc", undefined)).toBeNull();
    });
});

describe("EtagGuard", () => {
    it("throws on a range ETag that differs from the expected one", () => {
        const g = new EtagGuard("aaa");
        expect(() => g.check("\"aaa\"")).not.toThrow();
        expect(() => g.check("\"bbb\"")).toThrow(ContentChangedError);
    });
    it("adopts the first ETag when none was known, then holds ranges to it", () => {
        const g = new EtagGuard(null);
        g.check(null);
        expect(g.expected).toBeNull();
        g.check("W/\"AAA\"");
        expect(g.expected).toBe("aaa");
        expect(() => g.check("\"bbb\"")).toThrow(ContentChangedError);
    });
});
