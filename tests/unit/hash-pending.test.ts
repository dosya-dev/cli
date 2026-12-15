/**
 * A file whose server hash is still being computed.
 *
 * Files that land through multipart or the sync commit are hashed on the
 * server seconds to a couple of minutes later. The snapshot says so with
 * `hash_pending: true`, and the CLI uses that to tell "not hashed yet" from
 * "no hash coming":
 *   - `verify` waits (bounded by --hash-wait) and lists again instead of
 *     failing a file that just landed; --json says which files are pending;
 *   - `upload -r --skip-existing` does not send a same-size pending file
 *     again (it is the upload that just landed);
 *   - a server without the field behaves as before.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { compareFile, pathKey, type CompareResult, type LocalFile } from "../../src/compare";
import { settlePendingHashes, parseHashWait, summarize, HASH_WAIT_STEPS_MS, DEFAULT_HASH_WAIT_SECONDS } from "../../src/commands/verify";
import { buildRemotePaths } from "../../src/sync/remote";
import { parseArgs } from "../../src/parse-args";
import type { RemoteFile } from "../../src/sync/types";

setDefaultTimeout(60_000);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const hashFn = async (p: string) => sha(p === "/a" ? "hello" : p);

function remoteFile(relPath: string, size: number, extra: Partial<RemoteFile> = {}): RemoteFile {
    return { id: `id_${relPath}`, name: relPath, folderId: null, size, updatedAt: 1, version: 1, relPath, ...extra };
}

describe("snapshot rows to remote files", () => {
    const row = (id: string, extra: Record<string, unknown>) => ({ id, name: id, size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1, ...extra });

    it("carries hash_pending only for a row without a hash", () => {
        const m = buildRemotePaths([
            row("p", { content_hash: null, hash_status: "pending", hash_pending: true }),
            row("n", { content_hash: null, hash_status: "pending", hash_pending: false }),
            row("h", { content_hash: sha("x"), hash_status: "ok", hash_pending: true }),
            row("old", { content_hash: null, hash_status: "pending" }),
        ] as never, [], null);
        expect(m.get("p")?.hashPending).toBe(true);
        expect(m.get("n")?.hashPending).toBeUndefined();
        expect(m.get("h")?.hashPending).toBeUndefined();
        expect(m.get("h")?.contentHash).toBe(sha("x"));
        // A server that predates the field: nothing is pending.
        expect(m.get("old")?.hashPending).toBeUndefined();
    });
});

describe("compareFile with a pending server hash", () => {
    const local: LocalFile = { relPath: "a.txt", absPath: "/a", size: 5 };

    it("a same-size file is a size match marked pending", async () => {
        const r = await compareFile(local, remoteFile("a.txt", 5, { hashPending: true }), { hashFn });
        expect(r.verdict).toBe("size-match");
        expect(r.hashPending).toBe(true);
    });

    it("a size match with no hash coming is not marked pending", async () => {
        const r = await compareFile(local, remoteFile("a.txt", 5), { hashFn });
        expect(r.verdict).toBe("size-match");
        expect(r.hashPending).toBeUndefined();
    });

    it("a different size is different, pending or not", async () => {
        expect((await compareFile(local, remoteFile("a.txt", 6, { hashPending: true }), { hashFn })).verdict).toBe("different");
    });

    it("--size-only never reports pending", async () => {
        const r = await compareFile(local, remoteFile("a.txt", 5, { hashPending: true }), { hashFn, sizeOnly: true });
        expect(r.hashPending).toBeUndefined();
    });

    it("summarize counts pending files inside size_only", () => {
        const s = summarize([
            { relPath: "a", verdict: "size-match", localSize: 1, hashPending: true },
            { relPath: "b", verdict: "size-match", localSize: 1 },
        ], []);
        expect(s.size_only).toBe(2);
        expect(s.hash_pending).toBe(1);
    });
});

describe("settlePendingHashes", () => {
    const locals = new Map<string, LocalFile>([
        [pathKey("a.txt"), { relPath: "a.txt", absPath: "/a", size: 5 }],
        [pathKey("b.txt"), { relPath: "b.txt", absPath: "/b", size: 5 }],
    ]);
    const start: CompareResult[] = [
        { relPath: "a.txt", verdict: "size-match", localSize: 5, remoteSize: 5, hashPending: true },
        { relPath: "b.txt", verdict: "size-match", localSize: 5, remoteSize: 5 },
    ];

    it("lists again until the hash arrives, then compares it", async () => {
        const sleeps: number[] = [];
        let calls = 0;
        const out = await settlePendingHashes(start, locals, {
            budgetMs: 120_000,
            hashFn,
            sleep: async (ms) => { sleeps.push(ms); },
            relist: async () => {
                calls++;
                const a = calls < 3 ? remoteFile("a.txt", 5, { hashPending: true }) : remoteFile("a.txt", 5, { contentHash: sha("hello") });
                return new Map([[pathKey("a.txt"), a], [pathKey("b.txt"), remoteFile("b.txt", 5)]]);
            },
        });
        expect(calls).toBe(3);
        expect(sleeps).toEqual(HASH_WAIT_STEPS_MS.slice(0, 3));
        expect(out.results.find(r => r.relPath === "a.txt")?.verdict).toBe("match");
        // A file with no hash coming is left as it was, and was never the reason to wait.
        expect(out.results.find(r => r.relPath === "b.txt")).toEqual(start[1]);
        expect(out.waitedMs).toBe(HASH_WAIT_STEPS_MS.slice(0, 3).reduce((a, b) => a + b, 0));
    });

    it("never waits longer than the budget, and the file stays pending", async () => {
        const sleeps: number[] = [];
        const out = await settlePendingHashes(start, locals, {
            budgetMs: 40_000,
            hashFn,
            sleep: async (ms) => { sleeps.push(ms); },
            relist: async () => new Map([[pathKey("a.txt"), remoteFile("a.txt", 5, { hashPending: true })]]),
        });
        expect(sleeps.reduce((a, b) => a + b, 0)).toBe(40_000);
        expect(out.waitedMs).toBe(40_000);
        expect(out.results[0].hashPending).toBe(true);
    });

    it("does not wait at all when nothing is pending", async () => {
        let calls = 0;
        const out = await settlePendingHashes([start[1]], locals, {
            budgetMs: 120_000, hashFn, sleep: async () => {}, relist: async () => { calls++; return new Map(); },
        });
        expect(calls).toBe(0);
        expect(out.waitedMs).toBe(0);
    });

    it("--hash-wait parses seconds, 0 included", () => {
        expect(parseHashWait(undefined)).toBe(DEFAULT_HASH_WAIT_SECONDS);
        expect(parseHashWait("0")).toBe(0);
        expect(parseHashWait("30")).toBe(30);
        expect(parseArgs(["verify", "--hash-wait", "0", "a", "b"]).flags["hash-wait"]).toBe("0");
    });
});

// ── end to end against a fake server ────────────────────────────────────────

/** `hashedAfter`: the number of snapshot calls after which the hash shows; -1 = never, with no hash coming. */
interface FakeRemote { id: string; name: string; body: string; hashedAfter: number; legacy?: boolean }

const fake = { files: [] as FakeRemote[], snapshotCalls: 0, uploadedNames: [] as string[] };

let server: ReturnType<typeof Bun.serve>;
let base: string;
let home: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const p = url.pathname;
            if (p === "/api/sync/snapshot") {
                fake.snapshotCalls++;
                return Response.json({
                    ok: true,
                    files: fake.files.map(f => {
                        const hashed = f.hashedAfter >= 0 && fake.snapshotCalls > f.hashedAfter;
                        return {
                            id: f.id, name: f.name, size_bytes: Buffer.byteLength(f.body), mime_type: null,
                            folder_id: null, updated_at: 1, current_version: 1,
                            content_hash: hashed ? sha(f.body) : null, hash_status: hashed ? "ok" : "pending",
                            ...(f.legacy ? {} : { hash_pending: !hashed && f.hashedAfter >= 0 }),
                        };
                    }),
                    folders: [], nextCursor: null, hasMore: false,
                });
            }
            if (p.endsWith("/upload-limits")) return Response.json({ ok: true, max_concurrent_uploads: 5 });
            if (p === "/api/upload/batch") {
                const form = await req.formData();
                const manifest = JSON.parse(String(form.get("manifest"))) as { files: { name: string; field: string }[] };
                fake.uploadedNames.push(...manifest.files.map(f => f.name));
                return Response.json({ ok: true, results: manifest.files.map((f, i) => ({ field: f.field, ok: true, fileId: `file_new${i}`, name: f.name, version: 1 })) });
            }
            return Response.json({ ok: false, error: `unhandled ${req.method} ${p}` }, { status: 404 });
        },
    });
    base = `http://localhost:${server.port}`;
    home = mkdtempSync(join(tmpdir(), "dosya-hash-pending-"));
});

afterAll(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
    fake.files = [];
    fake.snapshotCalls = 0;
    fake.uploadedNames = [];
});

async function cli(...args: string[]) {
    const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "../../src/index.ts"), ...args], {
        env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home, DOSYA_API_BASE: base, DOSYA_API_KEY: "dos_test" },
        stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
}

function localTree(files: Record<string, string>): string {
    const dir = mkdtempSync(join(home, "tree-"));
    for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
    }
    return dir;
}

describe("dosya verify while dosya is still hashing (end to end)", () => {
    it("waits for the hash and then reports the file identical, exit 0", async () => {
        const dir = localTree({ "just-landed.bin": "fresh bytes" });
        fake.files = [{ id: "f1", name: "just-landed.bin", body: "fresh bytes", hashedAfter: 1 }];
        const r = await cli("verify", dir, "ws_t:", "--json", "--hash-wait", "1");
        const out = JSON.parse(r.stdout);
        expect(fake.snapshotCalls).toBe(2);
        expect(out.summary.identical).toBe(1);
        expect(out.hash_pending).toEqual([]);
        expect(out.hash_waited_seconds).toBe(1);
        expect(r.code).toBe(0);
    });

    it("--json tells a file still hashing from one with no hash coming", async () => {
        const dir = localTree({ "pending.bin": "aaa", "nohash.bin": "bbb" });
        fake.files = [
            { id: "f1", name: "pending.bin", body: "aaa", hashedAfter: 100 },
            { id: "f2", name: "nohash.bin", body: "bbb", hashedAfter: -1 },
        ];
        const r = await cli("verify", dir, "ws_t:", "--json", "--hash-wait", "0");
        const out = JSON.parse(r.stdout);
        expect(fake.snapshotCalls).toBe(1);
        expect(out.size_only.sort()).toEqual(["nohash.bin", "pending.bin"]);
        expect(out.hash_pending).toEqual(["pending.bin"]);
        expect(out.summary.hash_pending).toBe(1);
        expect(out.summary.size_only).toBe(2);
        expect(r.code).toBe(6);
    });

    it("text output names the files still being hashed separately", async () => {
        const dir = localTree({ "pending.bin": "aaa" });
        fake.files = [{ id: "f1", name: "pending.bin", body: "aaa", hashedAfter: 100 }];
        const r = await cli("verify", dir, "ws_t:", "--hash-wait", "0");
        expect(r.stdout).toContain("dosya is still hashing");
        expect(r.stderr).toContain("Still being hashed on dosya");
        expect(r.code).toBe(6);
    });

    it("does not wait for a file with no hash coming", async () => {
        const dir = localTree({ "nohash.bin": "bbb" });
        fake.files = [{ id: "f2", name: "nohash.bin", body: "bbb", hashedAfter: -1 }];
        const r = await cli("verify", dir, "ws_t:", "--json");
        expect(fake.snapshotCalls).toBe(1);
        expect(JSON.parse(r.stdout).hash_waited_seconds).toBe(0);
        expect(r.code).toBe(6);
    });
});

describe("dosya upload -r --skip-existing while dosya is still hashing (end to end)", () => {
    it("does not send a same-size file that is still being hashed again", async () => {
        const dir = localTree({ "pending.bin": "aaa", "nohash.bin": "bbb", "grown.bin": "cccc" });
        fake.files = [
            { id: "f1", name: "pending.bin", body: "aaa", hashedAfter: 100 },
            { id: "f2", name: "nohash.bin", body: "bbb", hashedAfter: -1 },
            // Pending, but the local file has a different size: it changed.
            { id: "f3", name: "grown.bin", body: "ccc", hashedAfter: 100 },
        ];
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t", "--json");
        expect(fake.uploadedNames.sort()).toEqual(["grown.bin", "nohash.bin"]);
        const out = JSON.parse(r.stdout);
        expect(out.skipped_files).toEqual(["pending.bin"]);
        expect(out.hash_pending_skipped).toEqual(["pending.bin"]);
        expect(out.size_only_resent).toBe(1);
        expect(r.code).toBe(0);
    });

    it("repeated runs while the hash is pending upload nothing", async () => {
        const dir = localTree({ "pending.bin": "aaa" });
        fake.files = [{ id: "f1", name: "pending.bin", body: "aaa", hashedAfter: 100 }];
        for (let i = 0; i < 3; i++) {
            const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t");
            expect(r.code).toBe(0);
        }
        expect(fake.uploadedNames).toEqual([]);
    });

    it("a server without the field: a same-size unhashed file is sent again, as before", async () => {
        const dir = localTree({ "old.bin": "aaa" });
        fake.files = [{ id: "f1", name: "old.bin", body: "aaa", hashedAfter: 100, legacy: true }];
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t", "--json");
        expect(fake.uploadedNames).toEqual(["old.bin"]);
        expect(JSON.parse(r.stdout).size_only_resent).toBe(1);
    });
});
