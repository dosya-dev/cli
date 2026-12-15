/**
 * The CLI as a backup tool (follow-up to the 2026-12-05 report).
 *
 *   - `sync run` reports each file's outcome and exits 6 when work was left
 *     undone, so a script can never read a partial run as success.
 *   - `verify` compares a local folder with dosya by size and SHA-256.
 *   - `upload -r --skip-existing` re-runs a backup without re-sending files
 *     dosya already holds.
 *
 * The end-to-end cases run the real CLI (`bun run src/index.ts`) against a
 * small in-process server with an isolated HOME, so no real config is read.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { cycleStatus, exitCodeForStatuses, perFileResults } from "../../src/sync/outcome";
import { compareFile, compareTrees, indexRemote, pathKey } from "../../src/compare";
import { summarize, verifyExitCode } from "../../src/commands/verify";
import { buildRemotePaths, isSha256, SyncRemote } from "../../src/sync/remote";
import { sha256File } from "../../src/hash";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import type { RemoteFile, SyncAction } from "../../src/sync/types";

// The end-to-end cases start a real `bun` process each; on a loaded machine
// that alone can pass the 5 s default.
setDefaultTimeout(60_000);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// ── sync run outcome ────────────────────────────────────────────────────────

describe("sync run status and exit code", () => {
    it("ok only when nothing failed and nothing is held back", () => {
        expect(cycleStatus({ applied: 3, failures: [], heldBack: { count: 0 } })).toBe("ok");
        expect(cycleStatus({ applied: 0, failures: [], heldBack: { count: 0 } })).toBe("ok");
    });

    it("held-back deletions are partial, not a clean run", () => {
        expect(cycleStatus({ applied: 0, failures: [], heldBack: { count: 15 } })).toBe("partial");
    });

    it("some files failed is partial; every file failed is failed", () => {
        const f = [{ action: "upload-new a.txt", path: "a.txt", error: "boom" }];
        expect(cycleStatus({ applied: 2, failures: f, heldBack: { count: 0 } })).toBe("partial");
        expect(cycleStatus({ applied: 0, failures: f, heldBack: { count: 0 } })).toBe("failed");
    });

    it("the worst pair decides the exit code", () => {
        expect(exitCodeForStatuses(["ok", "ok"])).toBe(EXIT.OK);
        expect(exitCodeForStatuses(["ok", "partial"])).toBe(EXIT.PARTIAL);
        expect(exitCodeForStatuses(["partial", "failed"])).toBe(EXIT.ERROR);
        expect(exitCodeForStatuses([])).toBe(EXIT.OK);
        expect(EXIT.PARTIAL).toBe(6);
    });
});

describe("per-file results", () => {
    const plan: SyncAction[] = [
        { kind: "upload-new", relPath: "sub/a.txt", localPath: "sub/a.txt", folderId: null },
        { kind: "upload-new", relPath: "sub/b.txt", localPath: "sub/b.txt", folderId: null },
        { kind: "download-new", relPath: "c.txt", remoteId: "f1", localPath: "c.txt" },
        { kind: "delete-local", localPath: "Old.txt", remoteId: "f2", relPath: "old.txt" },
        { kind: "move-local", fromPath: "x.txt", toPath: "y.txt", remoteId: "f3" },
    ];

    it("marks exactly the failed paths failed, with the server's reason", () => {
        const r = perFileResults(plan, [
            { action: "upload-new sub/b.txt", path: "sub/b.txt", error: "D1_ERROR: Network connection lost" },
            { action: "delete-local Old.txt", path: "Old.txt", error: "refused: unsafe" },
            { action: "move-local x.txt", path: "x.txt", error: "refused: y.txt already exists locally" },
        ]);
        expect(r.map(x => [x.path, x.status])).toEqual([
            ["sub/a.txt", "done"],
            ["sub/b.txt", "failed"],
            ["c.txt", "done"],
            ["old.txt", "failed"],
            ["x.txt", "failed"],
        ]);
        expect(r[1].error).toBe("D1_ERROR: Network connection lost");
    });

    it("a failure without a path marks every action of its kind failed, never done", () => {
        const r = perFileResults(plan, [{ action: "upload-new batch", error: "Commit failed" }]);
        expect(r.filter(x => x.action === "upload-new").every(x => x.status === "failed")).toBe(true);
        expect(r.find(x => x.path === "c.txt")?.status).toBe("done");
    });
});

// ── compare ─────────────────────────────────────────────────────────────────

const remoteFile = (relPath: string, size: number, contentHash?: string): RemoteFile =>
    ({ id: `f_${relPath}`, name: relPath.split("/").pop()!, folderId: null, size, updatedAt: 1, version: 1, relPath, ...(contentHash ? { contentHash } : {}) });

describe("compareFile", () => {
    const local = { relPath: "a.txt", absPath: "/x/a.txt", size: 5 };
    const hashFn = async () => sha("hello");

    it("missing, different size, same hash, different hash, no server hash", async () => {
        expect((await compareFile(local, undefined, { hashFn })).verdict).toBe("missing");
        expect((await compareFile(local, remoteFile("a.txt", 6, sha("hello!")), { hashFn })).verdict).toBe("different");
        expect((await compareFile(local, remoteFile("a.txt", 5, sha("hello")), { hashFn })).verdict).toBe("match");
        expect((await compareFile(local, remoteFile("a.txt", 5, sha("jello")), { hashFn })).verdict).toBe("different");
        expect((await compareFile(local, remoteFile("a.txt", 5), { hashFn })).verdict).toBe("size-match");
    });

    it("does not hash at all when sizes differ or --size-only", async () => {
        let calls = 0;
        const counting = async () => { calls++; return sha("hello"); };
        await compareFile(local, remoteFile("a.txt", 9, sha("x")), { hashFn: counting });
        await compareFile(local, remoteFile("a.txt", 5, sha("hello")), { hashFn: counting, sizeOnly: true });
        expect(calls).toBe(0);
    });

    it("matches a decomposed local name to the composed server name", async () => {
        const nfd = "Müller.txt";
        const remote = indexRemote([remoteFile("Müller.txt", 5, sha("hello"))]);
        expect(remote.get(pathKey(nfd))).toBeDefined();
        const t = await compareTrees([{ relPath: nfd, absPath: "/x", size: 5 }], remote, { hashFn });
        expect(t.results[0].verdict).toBe("match");
        expect(t.extra).toEqual([]);
    });

    it("lists server files with no local twin as extra", async () => {
        const remote = indexRemote([remoteFile("a.txt", 5, sha("hello")), remoteFile("only-there.txt", 1)]);
        const t = await compareTrees([local], remote, { hashFn });
        expect(t.extra.map(e => e.relPath)).toEqual(["only-there.txt"]);
    });
});

describe("verify exit code", () => {
    it("6 for missing, different or size-only; --strict also for extra", () => {
        const base = { identical: 3, size_only: 0, hash_pending: 0, different: 0, missing: 0, only_on_dosya: 0 };
        expect(verifyExitCode(base, false)).toBe(EXIT.OK);
        expect(verifyExitCode({ ...base, missing: 1 }, false)).toBe(EXIT.PARTIAL);
        expect(verifyExitCode({ ...base, different: 1 }, false)).toBe(EXIT.PARTIAL);
        // A size match is not proof the bytes are the same.
        expect(verifyExitCode({ ...base, size_only: 2 }, false)).toBe(EXIT.PARTIAL);
        expect(verifyExitCode({ ...base, size_only: 2, only_on_dosya: 4 }, false, true)).toBe(EXIT.OK);
        expect(verifyExitCode({ ...base, size_only: 2 }, true)).toBe(EXIT.PARTIAL);
        expect(verifyExitCode({ ...base, only_on_dosya: 1 }, false)).toBe(EXIT.OK);
        expect(verifyExitCode({ ...base, only_on_dosya: 1 }, true)).toBe(EXIT.PARTIAL);
    });

    it("summarize counts each verdict", () => {
        const s = summarize([
            { relPath: "a", verdict: "match", localSize: 1 },
            { relPath: "b", verdict: "size-match", localSize: 1 },
            { relPath: "c", verdict: "different", localSize: 1 },
            { relPath: "d", verdict: "missing", localSize: 1 },
        ], [{}, {}]);
        expect(s).toEqual({ identical: 1, size_only: 1, hash_pending: 0, different: 1, missing: 1, only_on_dosya: 2 });
    });
});

describe("hash plumbing", () => {
    it("sha256File streams the same digest as node:crypto", async () => {
        const dir = mkdtempSync(join(tmpdir(), "dosya-hash-"));
        try {
            const p = join(dir, "big.bin");
            const body = "x".repeat(3 * 1024 * 1024 + 7);
            writeFileSync(p, body);
            expect(await sha256File(p)).toBe(sha(body));
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it("buildRemotePaths keeps only well-formed hashes", () => {
        const files = [
            { id: "f1", name: "a", size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1, content_hash: sha("a"), hash_status: "ok" },
            { id: "f2", name: "b", size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1, content_hash: null, hash_status: "pending" },
            { id: "f3", name: "c", size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1, content_hash: "NOT-A-HASH", hash_status: "ok" },
        ];
        const m = buildRemotePaths(files as never, [], null);
        expect(m.get("f1")?.contentHash).toBe(sha("a"));
        expect(m.get("f2")?.contentHash).toBeUndefined();
        expect(m.get("f3")?.contentHash).toBeUndefined();
        expect(isSha256(sha("a"))).toBe(true);
        expect(isSha256(sha("a").toUpperCase())).toBe(false);
    });
});

// ── end to end against a fake server ────────────────────────────────────────

interface FakeRemote { id: string; name: string; folder_id: string | null; body: string; hashed: boolean }

const fake = {
    files: [] as FakeRemote[],
    folders: [] as { id: string; name: string; parent_id: string | null }[],
    snapshotQueries: [] as URLSearchParams[],
    uploadedNames: [] as string[],
    snapshotStatus: 200,
};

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
                fake.snapshotQueries.push(url.searchParams);
                if (fake.snapshotStatus !== 200) return Response.json({ ok: false, error: "This API key can only upload" }, { status: fake.snapshotStatus });
                const hashes = url.searchParams.get("hashes") === "1";
                return Response.json({
                    ok: true,
                    files: fake.files.map(f => ({
                        id: f.id, name: f.name, size_bytes: Buffer.byteLength(f.body), mime_type: null,
                        folder_id: f.folder_id, updated_at: 1, current_version: 1,
                        ...(hashes ? { content_hash: f.hashed ? sha(f.body) : null, hash_status: f.hashed ? "ok" : "pending" } : {}),
                    })),
                    folders: fake.folders.map(f => ({ ...f, file_count: 0 })),
                    nextCursor: null, hasMore: false,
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
    home = mkdtempSync(join(tmpdir(), "dosya-backup-e2e-"));
});

afterAll(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
    fake.files = [];
    fake.folders = [];
    fake.snapshotQueries = [];
    fake.uploadedNames = [];
    fake.snapshotStatus = 200;
});

/**
 * Async on purpose: the fake server runs in this process, and a synchronous
 * spawn would block the event loop it answers on.
 */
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

describe("dosya verify (end to end)", () => {
    it("asks for hashes and reports every kind of difference, exit 6", async () => {
        const dir = localTree({ "same.txt": "same", "changed.txt": "local!", "gone.txt": "x", "sub/unhashed.txt": "abc", "sub/edited.txt": "aaaa" });
        fake.folders = [{ id: "fld_sub", name: "sub", parent_id: null }];
        fake.files = [
            { id: "f1", name: "same.txt", folder_id: null, body: "same", hashed: true },
            { id: "f2", name: "changed.txt", folder_id: null, body: "server", hashed: true },
            { id: "f3", name: "unhashed.txt", folder_id: "fld_sub", body: "abc", hashed: false },
            { id: "f4", name: "edited.txt", folder_id: "fld_sub", body: "bbbb", hashed: true },
            { id: "f5", name: "extra.txt", folder_id: null, body: "e", hashed: true },
        ];
        const r = await cli("verify", dir, "ws_t:", "--json");
        expect(fake.snapshotQueries[0].get("hashes")).toBe("1");
        const out = JSON.parse(r.stdout);
        expect(out.summary).toEqual({ identical: 1, size_only: 1, hash_pending: 0, different: 2, missing: 1, only_on_dosya: 1 });
        expect(out.missing).toEqual(["gone.txt"]);
        expect(out.different.map((d: { path: string }) => d.path).sort()).toEqual(["changed.txt", "sub/edited.txt"]);
        expect(out.different.find((d: { path: string }) => d.path === "sub/edited.txt").local_sha256).toBe(sha("aaaa"));
        expect(out.only_on_dosya).toEqual(["extra.txt"]);
        expect(out.ok).toBe(false);
        expect(r.code).toBe(6);
    });

    it("exits 0 when everything is on dosya", async () => {
        const dir = localTree({ "a.txt": "A", "b/c.txt": "C" });
        fake.folders = [{ id: "fld_b", name: "b", parent_id: null }];
        fake.files = [
            { id: "f1", name: "a.txt", folder_id: null, body: "A", hashed: true },
            { id: "f2", name: "c.txt", folder_id: "fld_b", body: "C", hashed: true },
        ];
        const r = await cli("verify", dir, "ws_t:");
        expect(r.stdout).toContain("2 identical (SHA-256)");
        expect(r.code).toBe(0);
    });

    it("fails on files only matched by size unless told to accept them", async () => {
        const dir = localTree({ "a.txt": "A" });
        fake.files = [{ id: "f1", name: "a.txt", folder_id: null, body: "A", hashed: false }];
        const r = await cli("verify", dir, "ws_t:", "--json");
        expect(r.code).toBe(6);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, size_only: ["a.txt"] });
        expect((await cli("verify", dir, "ws_t:", "--strict")).code).toBe(6);
        expect((await cli("verify", dir, "ws_t:", "--size-only-ok")).code).toBe(0);
        expect((await cli("verify", dir, "ws_t:", "--size-only")).code).toBe(0);
    });

    it("a same-size, unhashed, different file is not proven: exit 6 even though sizes match", async () => {
        const dir = localTree({ "big.bin": "version B" });
        fake.files = [{ id: "f1", name: "big.bin", folder_id: null, body: "version A", hashed: false }];
        const r = await cli("verify", dir, "ws_t:", "--json");
        expect(r.code).toBe(6);
        expect(JSON.parse(r.stdout).ok).toBe(false);
    });

    it("says ok: false whenever it exits non-zero, including an unreadable local folder", async () => {
        if (process.getuid?.() === 0) return; // root reads a mode-0 folder anyway
        const dir = localTree({ "a.txt": "A", "sub/b.txt": "B" });
        fake.files = [{ id: "f1", name: "a.txt", folder_id: null, body: "A", hashed: true }];
        chmodSync(join(dir, "sub"), 0);
        try {
            const r = await cli("verify", dir, "ws_t:", "--json");
            const out = JSON.parse(r.stdout);
            expect(r.code).toBe(6);
            expect(out.ok).toBe(false);
            expect(out.local_incomplete).toBe(true);
        } finally {
            chmodSync(join(dir, "sub"), 0o755);
        }
    });
});

describe("dosya upload -r --skip-existing (end to end)", () => {
    it("uploads only new and changed files", async () => {
        const dir = localTree({ "same.txt": "same", "changed.txt": "new content", "new.txt": "n" });
        fake.files = [
            { id: "f1", name: "same.txt", folder_id: null, body: "same", hashed: true },
            { id: "f2", name: "changed.txt", folder_id: null, body: "old content", hashed: true },
        ];
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t", "--json");
        expect(fake.snapshotQueries[0].get("hashes")).toBe("1");
        expect(fake.uploadedNames.sort()).toEqual(["changed.txt", "new.txt"]);
        const out = JSON.parse(r.stdout);
        expect(out.skipped).toBe(1);
        expect(out.skipped_files).toEqual(["same.txt"]);
        expect(out.uploaded).toBe(2);
        expect(r.code).toBe(0);
    });

    it("uploads nothing when everything is already there", async () => {
        const dir = localTree({ "a.txt": "A" });
        fake.files = [{ id: "f1", name: "a.txt", folder_id: null, body: "A", hashed: true }];
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t");
        expect(fake.uploadedNames).toEqual([]);
        expect(r.stdout).toContain("Nothing new to upload");
        expect(r.code).toBe(0);
    });

    it("uploads a file dosya has not hashed yet even when its size matches", async () => {
        const dir = localTree({ "big.bin": "version B", "same.txt": "same" });
        fake.files = [
            { id: "f1", name: "big.bin", folder_id: null, body: "version A", hashed: false },
            { id: "f2", name: "same.txt", folder_id: null, body: "same", hashed: true },
        ];
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t", "--json");
        expect(fake.uploadedNames).toEqual(["big.bin"]);
        const out = JSON.parse(r.stdout);
        expect(out.skipped_files).toEqual(["same.txt"]);
        expect(out.size_only_resent).toBe(1);
        expect(r.code).toBe(0);
    });

    it("never falls back to uploading everything when the listing is refused", async () => {
        const dir = localTree({ "a.txt": "A" });
        fake.snapshotStatus = 403;
        const r = await cli("upload", dir, "-r", "--contents", "--skip-existing", "-w", "ws_t");
        expect(fake.uploadedNames).toEqual([]);
        expect(r.stderr).toContain("Nothing was uploaded");
        expect(r.code).not.toBe(0);
    });

    it("refuses --skip-existing without --recursive", async () => {
        const dir = localTree({ "a.txt": "A" });
        const r = await cli("upload", join(dir, "a.txt"), "--skip-existing", "-w", "ws_t");
        expect(r.code).toBe(EXIT.USAGE);
    });
});

describe("SyncRemote.snapshot", () => {
    it("sends hashes=1 only when asked", async () => {
        const remote = new SyncRemote(new DosyaClient(base, "dos_test"), "ws_t");
        await remote.snapshot(null);
        await remote.snapshot(null, { hashes: true });
        expect(fake.snapshotQueries[0].has("hashes")).toBe(false);
        expect(fake.snapshotQueries[1].get("hashes")).toBe("1");
    });
});
