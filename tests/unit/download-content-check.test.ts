/**
 * Downloads only replace a file with bytes that were checked:
 * - `download -r` checks every file's size and, when dosya has one, its
 *   SHA-256 before the temp file is renamed into place;
 * - a single download checks dosya's SHA-256 as well as the ETag;
 * - a parallel download whose ranges end early does not claim success with
 *   the missing bytes left as zeros.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { runCli } from "../helpers";

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

const BIG = 12 * 1024 * 1024;
const bigBody = new Uint8Array(BIG);
for (let i = 0; i < BIG; i++) bigBody[i] = (i * 31 + 7) & 0xff;

let server: ReturnType<typeof Bun.serve>;
let outDir: string;
let singleHash: string | null = null;
const shortened = new Set<string>();

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            const base = `http://localhost:${server.port}`;
            const p = url.pathname;
            if (p === "/api/sync/snapshot") {
                const hashes = url.searchParams.get("hashes") === "1";
                const f = (id: string, name: string, size: number, hash: string | null) => ({
                    id, name, size_bytes: size, mime_type: null, folder_id: null, updated_at: 1, current_version: 1,
                    ...(hashes ? { content_hash: hash, hash_status: hash ? "ok" : "pending" } : {}),
                });
                return Response.json({
                    ok: true,
                    files: [
                        f("f_good", "good.txt", 4, sha("good")),
                        f("f_bad", "bad.txt", 4, sha("good")),     // served "evil": same size, other bytes
                        f("f_short", "short.txt", 10, null),       // served 5 bytes
                        f("f_nohash", "nohash.txt", 2, null),
                    ],
                    folders: [], nextCursor: null, hasMore: false,
                });
            }
            if (p === "/api/sync/download-manifest") {
                const d = (fileId: string, body: string, size: number) => ({ fileId, url: `${base}/content/${body}`, name: fileId, size });
                return Response.json({ ok: true, downloads: [d("f_good", "good", 4), d("f_bad", "evil", 4), d("f_short", "hello", 10), d("f_nohash", "ok", 2)] });
            }
            if (p.startsWith("/content/")) return new Response(p.slice("/content/".length));

            if (p === "/api/files/file_s") {
                return Response.json({ ok: true, file: { id: "file_s", name: "small.txt", size_bytes: 4, mime_type: "text/plain", content_hash: singleHash } });
            }
            if (p === "/api/files/file_s/download") return new Response(null, { status: 302, headers: { location: `${base}/content/good` } });

            if (p === "/api/files/file_big") {
                return Response.json({ ok: true, file: { id: "file_big", name: "big.bin", size_bytes: BIG, mime_type: "application/octet-stream", content_hash: null } });
            }
            if (p === "/api/files/file_big/download") return new Response(null, { status: 302, headers: { location: `${base}/big` } });
            if (p === "/big") {
                const range = req.headers.get("range");
                const m = range && /^bytes=(\d+)-(\d+)$/.exec(range);
                if (!m) return new Response(bigBody);
                const start = Number(m[1]);
                let end = Number(m[2]);
                // No ETag, so nothing downstream can catch missing bytes but a
                // byte count. The first answer for each segment (keyed by its
                // end, which a retry keeps) stops halfway.
                if (end > 0 && !shortened.has(m[2])) {
                    shortened.add(m[2]);
                    end = start + Math.floor((end - start) / 2);
                }
                return new Response(bigBody.slice(start, end + 1), {
                    status: 206,
                    headers: { "content-range": `bytes ${start}-${end}/${BIG}` },
                });
            }
            return new Response("not found", { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => { outDir = mkdtempSync(join(tmpdir(), "dosya-dl-check-")); singleHash = null; shortened.clear(); });
afterEach(() => rmSync(outDir, { recursive: true, force: true }));

const env = () => ({ DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("download --recursive checks content before replacing anything", () => {
    it("keeps verified files, refuses wrong and truncated ones, and leaves the old file in place", async () => {
        writeFileSync(join(outDir, "bad.txt"), "ORIG");
        writeFileSync(join(outDir, "short.txt"), "ORIGINAL!!");
        const r = await runCli(["download", "--recursive", "ws_test", "-o", outDir, "--json", "--force"], env());
        const out = JSON.parse(r.stdout);
        expect(r.exitCode).not.toBe(0);
        expect(out.ok).toBe(false);
        expect(out.downloaded).toBe(2);
        const failed = Object.fromEntries(out.failures.map((f: { file: string; error: string }) => [f.file, f.error]));
        expect(Object.keys(failed).sort()).toEqual(["bad.txt", "short.txt"]);
        expect(failed["bad.txt"]).toContain("SHA-256");
        expect(failed["short.txt"]).toContain("incomplete");
        expect(readFileSync(join(outDir, "good.txt"), "utf8")).toBe("good");
        expect(readFileSync(join(outDir, "nohash.txt"), "utf8")).toBe("ok");
        expect(readFileSync(join(outDir, "bad.txt"), "utf8")).toBe("ORIG");
        expect(readFileSync(join(outDir, "short.txt"), "utf8")).toBe("ORIGINAL!!");
        // No temp files left behind.
        expect(readdirSync(outDir).sort()).toEqual(["bad.txt", "good.txt", "nohash.txt", "short.txt"]);
    });
});

describe("single download checks dosya's SHA-256", () => {
    it("saves a file whose hash matches and marks it verified", async () => {
        singleHash = sha("good");
        const r = await runCli(["download", "file_s", "-o", outDir, "--json"], env());
        expect(r.exitCode).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, verified: true });
        expect(readFileSync(join(outDir, "small.txt"), "utf8")).toBe("good");
    });

    it("discards a file whose hash does not match", async () => {
        singleHash = sha("other");
        const r = await runCli(["download", "file_s", "-o", outDir, "--json"], env());
        expect(r.exitCode).not.toBe(0);
        expect(existsSync(join(outDir, "small.txt"))).toBe(false);
        expect(readdirSync(outDir)).toEqual([]);
    });
});

describe("parallel download with ranges that end early", () => {
    it("fetches the rest instead of saving zeros, and the file is byte-exact", async () => {
        const out = join(outDir, "big.bin");
        const r = await runCli(["download", "file_big", "-o", out, "--json", "-c", "2"], env());
        expect(r.exitCode).toBe(0);
        const got = readFileSync(out);
        expect(got.length).toBe(BIG);
        expect(sha(got)).toBe(sha(bigBody));
    }, 30_000);
});
