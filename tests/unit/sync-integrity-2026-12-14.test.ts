/**
 * Sync engine integrity, end to end against a stateful fake of the API:
 * what the server confirms, what a failed transfer leaves behind, names the
 * local disk cannot keep apart, unreadable or missing sync roots, push-mode
 * divergence, download verification and a damaged state file.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, chmodSync, utimesSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { spawn } from "child_process";
import { DosyaClient } from "../../src/client";
import { runCycle, findNameCollisions } from "../../src/sync/engine";
import { loadState, saveState, removeState, SyncStateDamagedError } from "../../src/sync/state";
import { cycleStatus, perFileResults } from "../../src/sync/outcome";
import { gateSensitiveWrites } from "../../src/sync/sensitive-sync";
import { probeCaseInsensitive, resetCaseProbeCache, saveSyncConfig, syncStateDir } from "../../src/sync/config";
import { daemonPid, processIdentity } from "../../src/commands/sync";
import type { SyncPair, RemoteFile } from "../../src/sync/types";

interface FakeFile {
    id: string; name: string; folder_id: string; body: string; updated_at: number; version: number;
    /** Uploaded in parts, and recorded with this size, which is too high. */
    recordedInParts?: number;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const fake = {
    files: new Map<string, FakeFile>(),
    pending: new Map<string, string>(),
    nextId: 1,
    clock: 1000,
    /** "normal", "zero" (200 committed:0, no refusal), "replay" (rows written, all named in already_committed) */
    commit: "normal" as "normal" | "zero" | "replay",
    /** "normal", "silent" (no upload slot, no refusal, no skip count) */
    manifest: "normal" as "normal" | "silent",
    /** Downloads of these ids answer 500. */
    downloadFail: new Set<string>(),
    /** Downloads of these ids serve this body instead. */
    downloadBody: new Map<string, string>(),
    /** Version uploads of these ids answer 500. */
    versionFail: new Set<string>(),
    /** Snapshot for this folder id answers 500. */
    snapshotFailFolder: null as string | null,
    hashes: true,
    deleted: [] as string[],
    created: [] as string[],
    folders: [] as { id: string; name: string; parent_id: string | null }[],
};

function folderFor(name: string, parent: string | null): string {
    const hit = fake.folders.find(f => f.name === name && f.parent_id === parent);
    if (hit) return hit.id;
    const id = `fld_${fake.nextId++}`;
    fake.folders.push({ id, name, parent_id: parent });
    return id;
}

function addFile(name: string, body: string, folder = "fld_root"): string {
    const id = `f${fake.nextId++}`;
    fake.files.set(id, { id, name, folder_id: folder, body, updated_at: ++fake.clock, version: 1 });
    return id;
}
const byName = (name: string) => [...fake.files.values()].filter(f => f.name === name);

let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const p = url.pathname;
            if (p === "/api/sync/snapshot") {
                const folder = url.searchParams.get("folder_id");
                if (fake.snapshotFailFolder && folder === fake.snapshotFailFolder) {
                    return Response.json({ ok: false, error: "listing failed" }, { status: 500 });
                }
                const files = [...fake.files.values()].map(f => ({
                    id: f.id, name: f.name, size_bytes: f.recordedInParts ?? Buffer.byteLength(f.body), mime_type: null, folder_id: f.folder_id,
                    updated_at: f.updated_at, current_version: f.version,
                    ...(url.searchParams.get("hashes") === "1" && fake.hashes ? { content_hash: sha(f.body) } : {}),
                }));
                return Response.json({ ok: true, files, folders: [{ id: "fld_other", name: "Other", parent_id: null }, ...fake.folders], nextCursor: null, hasMore: false });
            }
            if (p === "/api/workspaces/ws_t") return Response.json({ ok: true, workspace: { default_region: "eu" } });
            if (p === "/api/workspaces/ws_t/upload-limits") return Response.json({ ok: true, max_concurrent_uploads: 5 });
            if (p === "/api/sync/manifest") {
                const body = await req.json() as { files: { relPath: string; name: string; size: number; folder_id: string | null }[] };
                if (fake.manifest === "silent") return Response.json({ ok: true, uploads: [] });
                const uploads = body.files.map(f => {
                    const fileId = `f${fake.nextId++}`;
                    return {
                        relPath: f.relPath, fileId, r2Key: `k/${fileId}`, name: f.name, url: `${base}/put/${fileId}`,
                        size: f.size, folderId: f.folder_id, contentType: "text/plain", ext: ".txt",
                    };
                });
                return Response.json({ ok: true, uploads, skipped: 0, refused: [] });
            }
            if (p === "/api/folders/batch") {
                const body = await req.json() as { folders: { name: string; parent_id: string | null }[] };
                return Response.json({ ok: true, folders: body.folders.map(f => ({ name: f.name, parent_id: f.parent_id, id: folderFor(f.name, f.parent_id) })) });
            }
            if (p === "/api/folders") {
                const body = await req.json() as { name: string; parent_id: string | null };
                return Response.json({ ok: true, folder: { id: folderFor(body.name, body.parent_id) } });
            }
            if (p.startsWith("/put/")) {
                fake.pending.set(p.slice(5), await req.text());
                return new Response(null, { status: 200 });
            }
            if (p === "/api/sync/commit") {
                const body = await req.json() as { files: { file_id: string; name: string; folder_id: string | null }[] };
                if (fake.commit === "zero") return Response.json({ ok: true, committed: 0, committed_at: ++fake.clock });
                const at = ++fake.clock;
                for (const f of body.files) {
                    fake.files.set(f.file_id, { id: f.file_id, name: f.name, folder_id: f.folder_id ?? "fld_root", body: fake.pending.get(f.file_id) ?? "", updated_at: at, version: 1 });
                    fake.created.push(f.name);
                }
                if (fake.commit === "replay") return Response.json({ ok: true, committed: 0, refused: [], already_committed: body.files.map(f => f.file_id), committed_at: at });
                return Response.json({ ok: true, committed: body.files.length, refused: [], committed_at: at });
            }
            if (p === "/api/upload/init") {
                const body = await req.json() as { file_id?: string };
                return Response.json({ ok: true, session_id: `s_${body.file_id}`, upload_url: `/api/upload/s_${body.file_id}`, resumable: null });
            }
            if (p.startsWith("/api/upload/s_")) {
                const id = p.slice("/api/upload/s_".length);
                const text = await req.text();
                if (fake.versionFail.has(id)) return Response.json({ ok: false, error: "boom" }, { status: 500 });
                const f = fake.files.get(id)!;
                f.body = text; f.version++; f.updated_at = ++fake.clock;
                return Response.json({ ok: true, file: { id, version: f.version, created_at: f.updated_at, size_bytes: Buffer.byteLength(text) } });
            }
            if (p === "/api/sync/download-manifest") {
                const body = await req.json() as { file_ids: string[] };
                return Response.json({ ok: true, downloads: body.file_ids.map(id => ({ fileId: id, url: `${base}/content/${id}`, name: id, size: Buffer.byteLength(fake.files.get(id)?.body ?? "") })) });
            }
            if (p.startsWith("/content/")) {
                const id = p.slice(9);
                if (fake.downloadFail.has(id)) return new Response("no", { status: 500 });
                return new Response(fake.downloadBody.get(id) ?? fake.files.get(id)?.body ?? "", {
                    headers: fake.files.get(id)?.recordedInParts ? { etag: `"${"ab".repeat(16)}-7"` } : {},
                });
            }
            if (req.method === "DELETE" && p.startsWith("/api/files/")) {
                const id = p.slice("/api/files/".length);
                fake.deleted.push(id);
                fake.files.delete(id);
                return Response.json({ ok: true });
            }
            return new Response("not found", { status: 404 });
        },
    });
    base = `http://localhost:${server.port}`;
});

afterAll(() => server.stop(true));

let root: string;
let cfgHome: string;
let pair: SyncPair;
let client: DosyaClient;

beforeEach(() => {
    cfgHome = mkdtempSync(join(tmpdir(), "dosya-integ-cfg-"));
    process.env.XDG_CONFIG_HOME = cfgHome;
    root = mkdtempSync(join(tmpdir(), "dosya-integ-root-"));
    pair = {
        id: "pi", local: root, remoteWorkspaceId: "ws_t", remoteFolderId: "fld_root",
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
    };
    client = new DosyaClient(base, "dos_test");
    Object.assign(fake, {
        files: new Map(), pending: new Map(), nextId: 1, clock: 1000, commit: "normal", manifest: "normal",
        downloadFail: new Set(), downloadBody: new Map(), versionFail: new Set(), snapshotFailFolder: null,
        hashes: true, deleted: [], created: [], folders: [],
    });
    resetCaseProbeCache();
});

afterEach(() => {
    try { chmodSync(join(root, "locked"), 0o755); } catch { /* none */ }
    rmSync(root, { recursive: true, force: true });
    rmSync(cfgHome, { recursive: true, force: true });
});

const local = (rel: string) => readFileSync(join(root, rel), "utf8");
/** Push a local file's mtime into the past, so a later edit reads as a change. */
const age = (rel: string) => utimesSync(join(root, rel), new Date(0), new Date(1_000));

describe("a commit the server does not confirm", () => {
    it("is a failure, is not recorded, and never turns into a local delete", async () => {
        for (const n of ["a", "b", "c"]) writeFileSync(join(root, `${n}.txt`), n);
        fake.commit = "zero";
        const r1 = await runCycle(client, pair, false);
        expect(r1.failures.map(f => f.path).sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
        expect(cycleStatus(r1)).toBe("failed");
        expect(perFileResults(r1.plan, r1.failures).every(f => f.status === "failed")).toBe(true);
        expect(Object.keys(loadState(pair.id).files)).toEqual([]);

        fake.commit = "normal";
        const r2 = await runCycle(client, pair, false);
        expect(r2.failures).toEqual([]);
        for (const n of ["a", "b", "c"]) expect(local(`${n}.txt`)).toBe(n);
        expect(fake.files.size).toBe(3);
    });
});

describe("a commit whose rows an earlier attempt already wrote", () => {
    it("counts the ids the server names in already_committed as confirmed", async () => {
        for (const n of ["a", "b"]) writeFileSync(join(root, `${n}.txt`), n);
        fake.commit = "replay";
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(Object.keys(loadState(pair.id).files)).toHaveLength(2);
    });
});

describe("a manifest that answers nothing for a file", () => {
    it("is a hard failure, not done", async () => {
        writeFileSync(join(root, "only.txt"), "x");
        fake.manifest = "silent";
        const r = await runCycle(client, pair, false);
        expect(r.failures).toHaveLength(1);
        expect(r.failures[0].pending).toBeUndefined();
        expect(perFileResults(r.plan, r.failures)[0].status).toBe("failed");
        expect(cycleStatus(r)).toBe("failed");
    });
});

describe("a server rename whose content transfer fails", () => {
    it("does not move the local file; the next run fetches the new content under the new name", async () => {
        writeFileSync(join(root, "a.txt"), "old content");
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        const f = fake.files.get(id)!;
        f.name = "b.txt"; f.body = "NEW content from server"; f.version++; f.updated_at = ++fake.clock;

        fake.downloadFail.add(id);
        const r1 = await runCycle(client, pair, false);
        expect(r1.failures.length).toBeGreaterThan(0);
        expect(local("a.txt")).toBe("old content");
        expect(existsSync(join(root, "b.txt"))).toBe(false);

        fake.downloadFail.clear();
        await runCycle(client, pair, false);
        expect(existsSync(join(root, "a.txt"))).toBe(false);
        expect(local("b.txt")).toBe("NEW content from server");
        expect((await runCycle(client, pair, false)).plan).toEqual([]);
    });

    it("keeps a local edit pending when its upload fails; the next run uploads it to the renamed file", async () => {
        writeFileSync(join(root, "a.txt"), "v1");
        age("a.txt");
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        fake.files.get(id)!.name = "b.txt";
        writeFileSync(join(root, "a.txt"), "local edit");

        fake.versionFail.add(id);
        const r1 = await runCycle(client, pair, false);
        expect(r1.failures.length).toBeGreaterThan(0);
        expect(local("a.txt")).toBe("local edit");

        fake.versionFail.clear();
        await runCycle(client, pair, false);
        expect(fake.files.get(id)!.body).toBe("local edit");
        expect(local("b.txt")).toBe("local edit");
        expect(fake.files.size).toBe(1);
    });
});

describe("names that differ only in case or Unicode form", () => {
    it("are detected when the disk folds them, and only then", () => {
        const remote = new Map<string, RemoteFile>();
        const add = (id: string, relPath: string) => remote.set(id, { id, name: relPath.split("/").pop()!, folderId: null, size: 1, updatedAt: 1, version: 1, relPath });
        add("1", "A.txt"); add("2", "a.txt");
        add("3", "café.txt"); add("4", "café.txt");
        add("5", "Docs/x.txt"); add("6", "docs/y.txt");
        add("7", "plain.txt");
        const hit = findNameCollisions(remote, true);
        expect([...hit.ids].sort()).toEqual(["1", "2", "3", "4", "5", "6"]);
        expect(findNameCollisions(remote, false).ids.size).toBe(0);
    });

    it("are never downloaded, uploaded or deleted; every run says so and is partial", async () => {
        if (!probeCaseInsensitive(root)) return; // only meaningful on a case-folding disk
        addFile("A.txt", "first");
        addFile("a.txt", "second");
        addFile("café.txt", "nfc");
        addFile("café.txt", "nfd");
        for (let i = 0; i < 3; i++) {
            const r = await runCycle(client, pair, false);
            expect(r.plan).toEqual([]);
            expect(r.failures).toHaveLength(4);
            expect(r.failures.every(f => f.pending)).toBe(true);
            expect(cycleStatus(r)).toBe("partial");
        }
        expect(fake.deleted).toEqual([]);
        expect(fake.files.size).toBe(4);
        expect(readdirSync(root)).toEqual([]);
    });

    it("leave an existing local file and its record alone", async () => {
        if (!probeCaseInsensitive(root)) return;
        writeFileSync(join(root, "a.txt"), "mine");
        await runCycle(client, pair, false);
        addFile("A.txt", "twin");
        for (let i = 0; i < 2; i++) {
            const r = await runCycle(client, pair, false);
            expect(r.plan).toEqual([]);
        }
        expect(local("a.txt")).toBe("mine");
        expect(fake.deleted).toEqual([]);
        expect(Object.keys(loadState(pair.id).files)).toHaveLength(1);
    });
});

describe("untracked files that are identical on both sides", () => {
    it("are adopted, not turned into conflicted copies (keep-both)", async () => {
        pair.conflictStrategy = "keep-both";
        for (let i = 0; i < 3; i++) {
            writeFileSync(join(root, `f${i}.txt`), `c${i}`);
            addFile(`f${i}.txt`, `c${i}`);
        }
        writeFileSync(join(root, "diff.txt"), "local");
        addFile("diff.txt", "remot"); // same size, other bytes: still a conflict
        const r = await runCycle(client, pair, false);
        expect(r.plan.map(a => a.kind)).toEqual(["conflict"]);
        expect(Object.keys(loadState(pair.id).files)).toHaveLength(4);
        expect(readdirSync(root).filter(n => n.includes("conflicted"))).toEqual(["diff (conflicted copy).txt"]);
    });

    it("are not adopted on size alone when the server has no checksum", async () => {
        pair.conflictStrategy = "keep-both";
        fake.hashes = false;
        writeFileSync(join(root, "f.txt"), "same");
        addFile("f.txt", "same");
        const r = await runCycle(client, pair, false);
        expect(r.plan.map(a => a.kind)).toEqual(["conflict"]);
    });
});

describe("a missing or unreadable sync root", () => {
    it("is an error, not an empty folder", async () => {
        addFile("a.txt", "a");
        pair.local = join(root, "not-mounted");
        await expect(runCycle(client, pair, false)).rejects.toThrow(/does not exist/);
        expect(existsSync(pair.local)).toBe(false);
        expect(fake.deleted).toEqual([]);
    });

    it("an unreadable subfolder makes the run partial and deletes nothing on the server", async () => {
        if (process.getuid?.() === 0) return; // root reads everything
        mkdirSync(join(root, "locked"));
        writeFileSync(join(root, "locked", "x.txt"), "x");
        writeFileSync(join(root, "top.txt"), "t");
        pair.syncMode = "push-safe";
        await runCycle(client, pair, false);
        pair.syncMode = "two-way";
        chmodSync(join(root, "locked"), 0o000);
        const r = await runCycle(client, pair, false);
        expect(r.unreadable).toEqual(["locked"]);
        expect(cycleStatus(r)).toBe("partial");
        expect(fake.deleted).toEqual([]);
        expect(fake.files.size).toBe(2);
    });
});

describe("push modes", () => {
    it("a server rename does not make a duplicate; a later local edit uploads to the renamed file", async () => {
        pair.syncMode = "push";
        writeFileSync(join(root, "a.txt"), "content");
        age("a.txt");
        await runCycle(client, pair, false);
        const id = byName("a.txt")[0].id;
        const f = fake.files.get(id)!;
        f.name = "renamed.txt"; f.updated_at = ++fake.clock;
        for (let i = 0; i < 2; i++) {
            const r = await runCycle(client, pair, false);
            expect(r.plan).toEqual([]);
            expect(cycleStatus(r)).toBe("ok");
        }
        expect(fake.files.size).toBe(1);
        writeFileSync(join(root, "a.txt"), "edited");
        await runCycle(client, pair, false);
        expect(fake.files.size).toBe(1);
        expect(fake.files.get(id)!.body).toBe("edited");
    });

    it("push-safe reports a server-side change on every run instead of absorbing it", async () => {
        pair.syncMode = "push-safe";
        writeFileSync(join(root, "doc.txt"), "mine");
        age("doc.txt");
        await runCycle(client, pair, false);
        const f = byName("doc.txt")[0];
        f.body = "overwritten by someone else"; f.version++; f.updated_at = ++fake.clock;
        for (let i = 0; i < 3; i++) {
            const r = await runCycle(client, pair, false);
            expect(r.diverged.map(d => d.relPath)).toEqual(["doc.txt"]);
            expect(cycleStatus(r)).toBe("partial");
        }
        writeFileSync(join(root, "doc.txt"), "mine again");
        const r = await runCycle(client, pair, false);
        expect(r.diverged).toEqual([]);
        expect(f.body).toBe("mine again");
    });

    it("push-safe uploads a local file again after its server folder was deleted", async () => {
        // A backup holds every local file: what was removed on the server
        // comes back from the source, and nothing local is ever deleted.
        pair.syncMode = "push-safe";
        writeFileSync(join(root, "a.txt"), "a");
        await runCycle(client, pair, false);
        fake.files.clear();
        await runCycle(client, pair, false);
        await runCycle(client, pair, false);
        expect(local("a.txt")).toBe("a");
        expect(byName("a.txt")).toHaveLength(1);
    });
});

describe("downloads are checked before they replace anything", () => {
    it("wrong length: failed, local file unchanged, retried until right", async () => {
        writeFileSync(join(root, "doc.txt"), "correct content v1");
        age("doc.txt");
        await runCycle(client, pair, false);
        const f = byName("doc.txt")[0];
        f.body = "correct content v2"; f.version++; f.updated_at = ++fake.clock;
        fake.downloadBody.set(f.id, "WRONG");
        const r = await runCycle(client, pair, false);
        expect(r.failures[0].error).toContain("incomplete or wrong");
        expect(local("doc.txt")).toBe("correct content v1");
        expect(readdirSync(root).filter(n => n.includes("partial"))).toEqual([]);
        fake.downloadBody.clear();
        await runCycle(client, pair, false);
        expect(local("doc.txt")).toBe("correct content v2");
    });

    for (const hashes of [true, false]) {
        it(`an old file whose recorded size is too high arrives, and is in sync (${hashes ? "with" : "without"} a checksum)`, async () => {
            fake.hashes = hashes;
            const id = addFile("old.bin", "all of it");
            fake.files.get(id)!.recordedInParts = 14;
            expect((await runCycle(client, pair, false)).failures).toEqual([]);
            expect(local("old.bin")).toBe("all of it");
            expect((await runCycle(client, pair, false)).plan).toEqual([]);
            rmSync(join(root, "old.bin"));
            writeFileSync(join(root, "other.txt"), "keeps the folder from looking empty");
            await runCycle(client, pair, false, undefined, { allowMassDelete: true });
            expect(fake.deleted).toEqual([id]);
        });
    }

    it("same length, other bytes: rejected by checksum", async () => {
        const id = addFile("doc.txt", "abcdef");
        fake.downloadBody.set(id, "ABCDEF");
        const r = await runCycle(client, pair, false);
        expect(r.failures[0].error).toContain("checksum");
        expect(existsSync(join(root, "doc.txt"))).toBe(false);
    });
});

describe("a keep-both conflict on a sensitive path whose pull was refused", () => {
    it("still uploads the local edit", () => {
        const remote = new Map<string, RemoteFile>([["r1", { id: "r1", name: ".zshrc", folderId: null, size: 9, updatedAt: 5, version: 2, relPath: ".zshrc" }]]);
        const prev = { r1: { path: ".zshrc", reason: "it is a shell startup file", remoteUpdatedAt: 5, remoteSize: 9, remoteVersion: 2, refusedAt: 1 } };
        const records = { r1: { remoteId: "r1", remoteName: ".zshrc", remoteFolderId: null, remoteSize: 4, remoteUpdatedAt: 2, remoteVersion: 1, localPath: ".zshrc", localSize: 4, localMtimeMs: 2_000, syncedAt: 2 } };
        const out = gateSensitiveWrites(
            [{ kind: "conflict", relPath: ".zshrc", remoteId: "r1", localMtimeMs: 6_000, remoteUpdatedAt: 5, remoteSize: 9 }],
            prev, remote, { allow: false, dryRun: false, records, edits: new Map([["r1", { kind: "edited" }]]) },
        );
        expect(out.actions).toEqual([{ kind: "upload-update", relPath: ".zshrc", localPath: ".zshrc", folderId: null, remoteId: "r1" }]);
        expect(out.skipped[0].uploadInstead).toBe(true);
    });
});

describe("a damaged state file", () => {
    it("stops the pair, is kept as a backup, and keeps blocking until reset", async () => {
        writeFileSync(join(root, "a.txt"), "a");
        await runCycle(client, pair, false);
        const path = join(syncStateDir(), `${pair.id}.json`);
        writeFileSync(path, "{ not json");
        expect(() => loadState(pair.id)).toThrow(SyncStateDamagedError);
        expect(readdirSync(syncStateDir()).some(n => n.startsWith(`${pair.id}.json.corrupt-`))).toBe(true);
        // Still blocked with no state file left in place.
        await expect(runCycle(client, pair, false)).rejects.toThrow(/sync reset/);
        removeState(pair.id);
        expect(loadState(pair.id).files).toEqual({});
    });

    it("a valid JSON value of the wrong shape is damaged too", () => {
        saveState({ pairId: "px", lastFullSyncAt: 1, files: {}, folders: {}, permanentFailures: {} });
        writeFileSync(join(syncStateDir(), "px.json"), JSON.stringify({ files: [] }));
        expect(() => loadState("px")).toThrow(SyncStateDamagedError);
    });
});

describe("sync stop and a reused pid", () => {
    const pidFile = () => join(cfgHome, "watch.pid");

    it("does not accept a process whose identity differs from the recorded one", async () => {
        if (process.platform === "win32") return;
        const other = spawn("/bin/sleep", ["30"]);
        try {
            await Bun.sleep(100);
            writeFileSync(pidFile(), JSON.stringify({ pid: other.pid, identity: "start:Thu Jan  1 00:00:00 1970" }));
            expect(daemonPid(pidFile())).toBeNull();
            // A bare pid (older CLI) counts only for a process running `sync watch`.
            writeFileSync(pidFile(), String(other.pid));
            expect(daemonPid(pidFile())).toBeNull();
            // The recorded identity of the very same process is accepted.
            writeFileSync(pidFile(), JSON.stringify({ pid: other.pid, identity: processIdentity(other.pid!) }));
            expect(daemonPid(pidFile())).toBe(other.pid!);
        } finally {
            other.kill();
        }
    });
});

describe("sync run with several pairs (end to end)", () => {
    async function cli(...args: string[]) {
        const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "../../src/index.ts"), ...args], {
            env: { PATH: process.env.PATH ?? "", HOME: cfgHome, XDG_CONFIG_HOME: cfgHome, DOSYA_API_BASE: base, DOSYA_API_KEY: "dos_test" },
            stdout: "pipe", stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { code, stdout, stderr };
    }

    it("a pair whose listing fails does not stop the next one; --json still prints, exit non-zero", async () => {
        const other = mkdtempSync(join(tmpdir(), "dosya-integ-b-"));
        try {
            writeFileSync(join(root, "a.txt"), "a");
            writeFileSync(join(other, "b.txt"), "b");
            saveSyncConfig({
                pairs: [
                    { ...pair, id: "aaaaaaaaaaaa" },
                    { ...pair, id: "bbbbbbbbbbbb", local: other, remoteFolderId: "fld_other" },
                ],
            });
            fake.snapshotFailFolder = "fld_root";
            const r = await cli("sync", "run", "--json");
            const out = JSON.parse(r.stdout) as { pair: string; status: string; error?: string }[];
            expect(out.map(p => [p.pair, p.status])).toEqual([["aaaaaaaaaaaa", "failed"], ["bbbbbbbbbbbb", "ok"]]);
            expect(out[0].error).toContain("listing failed");
            expect(byName("b.txt")).toHaveLength(1);
            expect(r.code).not.toBe(0);
        } finally {
            rmSync(other, { recursive: true, force: true });
        }
    }, 60_000);
});
