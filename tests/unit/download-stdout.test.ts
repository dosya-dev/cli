// `dosya download <file> -o -` hands over the whole file or says that it did
// not. The real CLI writes into a real pipe here, from a storage that knows
// ranges. And one exception to the rule that a download has the recorded size:
// a file uploaded in parts long ago can have one that is too high.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

setDefaultTimeout(60_000);

const MB = 1024 * 1024;
const SIZE = 20 * MB + 123;
const data = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i++) data[i] = Math.imul(i, 2654435761) >>> 24;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A real zip of stored files, so that it has a true end record. */
function zip(names: string[]): Uint8Array<ArrayBuffer> {
    const parts: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let at = 0;
    const body = new Uint8Array(100_000).fill(65);
    const crc = Bun.hash.crc32(body);
    for (const name of names) {
        const n = new TextEncoder().encode(name);
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true);
        h.setUint32(18, body.length, true); h.setUint32(22, body.length, true); h.setUint16(26, n.length, true);
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true);
        c.setUint32(20, body.length, true); c.setUint32(24, body.length, true); c.setUint16(28, n.length, true); c.setUint32(42, at, true);
        parts.push(new Uint8Array(h.buffer), n, body);
        central.push(new Uint8Array(c.buffer), n);
        at += 30 + n.length + body.length;
    }
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, names.length, true); e.setUint16(10, names.length, true);
    e.setUint32(12, central.reduce((sum, b) => sum + b.length, 0), true); e.setUint32(16, at, true);
    return Buffer.concat([...parts, ...central, new Uint8Array(e.buffer)]);
}

interface Mode {
    /** What the record says; the storage always holds `bytes`. */
    recorded: number;
    bytes: Uint8Array<ArrayBuffer>;
    /** A proxy that knows no ranges: every answer is a 200 with all of it. */
    noRanges: boolean;
    /** Which answers of the storage break off after 1 MB. */
    cut: "none" | "second" | "all";
    /** The first link works for so many requests. */
    linkLives: number;
    /** The storage marks a file that was uploaded in parts. */
    inParts: boolean;
    /** From this request on the storage holds another version. */
    changesAt: number;
    /** Milliseconds between two pieces of 256 KB. */
    pace: number;
    zip: { names: string[]; bytes?: number; chunk: number; pause: number };
}
let mode: Mode;
let hits = 0;
let links = 0;
let server: ReturnType<typeof Bun.serve>;
let dir: string;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-stdout-"));
    mkdirSync(join(dir, "cwd"));
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        idleTimeout: 0,
        async fetch(req): Promise<Response> {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/download")) return new Response(null, { status: 302, headers: { location: `${url.origin}/blob?link=${++links}` } });
            if (url.pathname.startsWith("/api/files/file_")) {
                return Response.json({ ok: true, file: { id: "file_X", name: "x.bin", size_bytes: mode.recorded, mime_type: "application/octet-stream", current_version: 1, content_hash: null } });
            }
            if (url.pathname === "/api/files/download-zip") {
                const all = zip(mode.zip.names);
                const upto = mode.zip.bytes ?? all.length;
                let at = 0;
                return new Response(new ReadableStream({
                    async pull(c) {
                        await Bun.sleep(mode.zip.pause);
                        if (at >= upto) { c.close(); return; }
                        c.enqueue(all.subarray(at, Math.min(at + mode.zip.chunk, upto)));
                        at += mode.zip.chunk;
                    },
                }), { headers: { "content-type": "application/zip" } });
            }
            if (url.pathname !== "/blob") return Response.json({ ok: false, error: `no route ${url.pathname}` }, { status: 404 });
            hits++;
            if (url.searchParams.get("link") === "1" && hits > mode.linkLives) return new Response("expired", { status: 403 });
            const size = mode.bytes.length;
            const range = mode.noRanges ? null : /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
            const from = range ? Number(range[1]) : 0;
            const to = Math.min(range ? Number(range[2]) : size - 1, size - 1);
            if (range && from >= size) return new Response("", { status: 416 });
            const headers: Record<string, string> = { etag: mode.inParts ? `"${"ab".repeat(16)}-77"` : hits >= mode.changesAt ? '"new"' : '"old"' };
            if (range) headers["content-range"] = `bytes ${from}-${to}/${size}`;
            if (mode.pace) {
                let at = from;
                headers["content-length"] = String(to + 1 - from);
                return new Response(new ReadableStream({
                    async pull(c) {
                        if (at > to) { c.close(); return; }
                        await Bun.sleep(mode.pace);
                        c.enqueue(mode.bytes.subarray(at, Math.min(at + 256 * 1024, to + 1)));
                        at += 256 * 1024;
                    },
                }), { status: range ? 206 : 200, headers });
            }
            const cut = mode.cut === "all" || (mode.cut === "second" && hits === 2);
            if (!cut) return new Response(mode.bytes.subarray(from, to + 1), { status: range ? 206 : 200, headers });
            return new Response(new ReadableStream({
                start(c) { c.enqueue(mode.bytes.subarray(from, Math.min(from + MB, to))); c.close(); },
            }), { status: range ? 206 : 200, headers });
        },
    });
});
afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
    hits = 0;
    links = 0;
    mode = {
        recorded: SIZE, bytes: data, noRanges: false, cut: "none", linkLives: Infinity, changesAt: Infinity, inParts: false, pace: 0,
        zip: { names: ["a.txt", "b.txt"], chunk: 65_536, pause: 1 },
    };
});

const cli = join(import.meta.dir, "../../src/index.ts");
const env = () => ({
    ...process.env as Record<string, string>, XDG_CONFIG_HOME: join(dir, "xdg"), DOSYA_API_KEY: "dos_test",
    DOSYA_API_BASE: `http://127.0.0.1:${server.port}`,
});
const start = (args: string[], more: Record<string, string> = {}) => Bun.spawn([process.execPath, "run", cli, "download", ...args], {
    cwd: join(dir, "cwd"), stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...env(), ...more },
});
async function run(args: string[], more: Record<string, string> = {}) {
    const p = start(args, more);
    const [out, stderr] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text()]);
    return { out: new Uint8Array(out), stderr, code: await p.exited };
}
/** Into a program that does something else for `seconds` before it reads. */
async function runIntoSlowReader(args: string[], seconds: number, more: Record<string, string>) {
    const to = join(dir, `slow-${crypto.randomUUID()}`);
    const line = `"$@" | (sleep ${seconds}; cat > "${to}"); exit \${PIPESTATUS[0]}`;
    const p = Bun.spawn(["bash", "-c", line, "bash", process.execPath, "run", cli, "download", ...args], {
        cwd: join(dir, "cwd"), stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...env(), ...more },
    });
    const stderr = await new Response(p.stderr).text();
    const code = await p.exited;
    return { out: new Uint8Array(readFileSync(to)), stderr, code };
}
const isWhole = (r: { out: Uint8Array; code: number; stderr: string }) =>
    expect({ sha: sha(r.out), code: r.code, stderr: r.stderr }).toEqual({ sha: sha(mode.bytes), code: 0, stderr: "" });

describe("one file to standard output", () => {
    it("is whole", async () => isWhole(await run(["file_X", "-o", "-"])));

    for (const noRanges of [false, true]) {
        const storage = noRanges ? "without ranges" : "with ranges";
        it(`is whole when the reader pauses for longer than a dead connection may (${storage})`, async () => {
            mode.noRanges = noRanges;
            mode.pace = 50;
            isWhole(await runIntoSlowReader(["file_X", "-o", "-"], 3, { DOSYA_STALL_TIMEOUT_MS: "1000" }));
        });

        it(`fails when every connection is cut (${storage})`, async () => {
            mode.noRanges = noRanges;
            mode.cut = "all";
            const r = await run(["file_X", "-o", "-"]);
            expect(r.code).toBe(1);
            expect(r.stderr).toMatch(/connection ended after \d+ of \d+ bytes/);
        });
    }

    it("goes on after one cut, and with a new link", async () => {
        mode.cut = "second";
        isWhole(await run(["file_X", "-o", "-"]));
        mode.cut = "none";
        [hits, links, mode.linkLives] = [0, 0, 1];
        isWhole(await run(["file_X", "-o", "-"]));
        expect(links).toBe(2);
    });

    it("never mixes two versions", async () => {
        mode.changesAt = 3;
        const r = await run(["file_X", "-o", "-"]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("File changed on the server during download");
    });

    it("ends with one sentence when the reader is gone", async () => {
        const p = start(["file_X", "-o", "-"]);
        const reader = p.stdout.getReader();
        await reader.read();
        await reader.cancel();
        expect(await new Response(p.stderr).text()).toBe("error: Stopped: the program that reads the output has ended.\n");
        expect(await p.exited).toBe(1);
    });

    it("sends an empty file", async () => {
        Object.assign(mode, { recorded: 0, bytes: new Uint8Array(0) });
        isWhole(await run(["file_X", "-o", "-"]));
    });
});

describe("a recorded size that is too high", () => {
    beforeEach(() => { mode.inParts = true; });
    const save = async (...args: string[]) => {
        const to = join(dir, `out-${crypto.randomUUID()}`);
        const r = await run(["file_X", "-o", to, "--json", ...args]);
        expect(r.stderr).toBe("");
        expect(r.code).toBe(0);
        expect(sha(readFileSync(to))).toBe(sha(mode.bytes));
        expect(JSON.parse(new TextDecoder().decode(r.out)).size).toBe(mode.bytes.length);
    };

    it("does not refuse a file that came whole: to standard output", async () => {
        mode.recorded = SIZE + 5 * MB;
        isWhole(await run(["file_X", "-o", "-"]));
        mode.noRanges = true;
        isWhole(await run(["file_X", "-o", "-"]));
    });

    it("into a file, over several connections, one, and without ranges", async () => {
        mode.recorded = SIZE + 5 * MB;
        await save();
        await save("-c", "1");
        mode.noRanges = true;
        await save();
    });

    it("into a file, when the recorded end lies in a part of its own", async () => {
        mode.recorded = SIZE * 2;
        await save();
    });

    it("is still a short answer when the file was not uploaded in parts, or when more came than recorded", async () => {
        for (const [inParts, recorded] of [[false, 2000], [true, 500]] as const) {
            Object.assign(mode, { inParts, recorded, bytes: data.subarray(0, 1000) });
            const r = await run(["file_X", "-o", join(dir, "short")]);
            expect(r.code).toBe(1);
            expect(r.stderr).toContain("Incomplete download");
        }
    });

    it("still refuses a file that is cut", async () => {
        mode.cut = "all";
        mode.noRanges = true;
        const r = await run(["file_X", "-o", join(dir, "cut"), "-c", "1"]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("Incomplete download");
    });
});

describe("a zip", () => {
    const args = ["--zip", "file_X", "file_Y", "-o"];

    it("is whole, also for a reader that pauses", async () => {
        const r = await runIntoSlowReader([...args, "-"], 3, { DOSYA_STALL_TIMEOUT_MS: "1000" });
        expect({ code: r.code, sha: sha(r.out), stderr: r.stderr }).toEqual({ code: 0, sha: sha(zip(mode.zip.names)), stderr: "" });
    });

    it("fails when it ends in the middle, to standard output and into a file", async () => {
        mode.zip.bytes = 120_000;
        const r = await run([...args, "-"]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("The zip is not complete");
        const to = join(dir, "cut.zip");
        const f = await run([...args, to]);
        expect(f.code).toBe(1);
        expect(f.stderr).toContain("The zip is not complete");
        expect(await Bun.file(to).exists()).toBe(false);
    });

    it("says when a file is missing in it, and still saves the rest", async () => {
        mode.zip.names = ["a.txt"];
        const r = await run([...args, "-"]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("The zip holds 1 of the 2 files.");
        const to = join(dir, "less.zip");
        const f = await run([...args, to]);
        expect(f.code).toBe(1);
        expect(f.stderr).toContain("The zip holds 1 of the 2 files.");
        expect(sha(readFileSync(to))).toBe(sha(zip(["a.txt"])));
    });

    it("may take as long as it needs while bytes arrive, and not when they stop", async () => {
        mode.zip.chunk = 20_000;
        mode.zip.pause = 300; // about 3 seconds in all
        const slow = await run([...args, join(dir, "slow.zip"), "--timeout", "1"], { DOSYA_STALL_TIMEOUT_MS: "1500" });
        expect(slow.stderr).toBe("");
        expect(slow.code).toBe(0);
        mode.zip.pause = 3000;
        const dead = await run([...args, join(dir, "dead.zip")], { DOSYA_STALL_TIMEOUT_MS: "1000" });
        expect(dead.code).not.toBe(0);
        expect(dead.stderr).toContain("stalled");
    });
});

it("the help names standard output", async () => {
    expect(new TextDecoder().decode((await run(["--help"])).out)).toContain("-o -");
});
