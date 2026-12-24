/**
 * Bug report 2026-12-05 (CLI 1.1.8), engine side, run end to end against a
 * local mock of the API.
 *
 * Issue 2: the server listing a run plans from did not show files the
 * previous run had just uploaded into an existing subfolder. The edited files
 * were planned as new uploads, the server refused (or skipped) them, and the
 * CLI recorded them as uploaded anyway, under file ids that named no row. One
 * run later the listing caught up, those records read as "deleted on the
 * server, unchanged locally", and sync deleted the edited local copies.
 *
 * Issues 3 and 4: deletions held back by the mass-delete guard were dropped
 * from the state, so the next run copied every "deleted" file back.
 *
 * Issue 9: sync ran 8 upload sessions at once against a workspace cap of 5.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, describeHeldBack } from "../../src/sync/engine";
import { cycleStatus } from "../../src/sync/outcome";
import { loadState, saveState } from "../../src/sync/state";
import type { SyncPair, SyncFileRecord } from "../../src/sync/types";

interface SnapFile { id: string; name: string; size_bytes: number; mime_type: null; folder_id: string | null; updated_at: number; current_version: number }

const api = {
    snapshotFiles: [] as SnapFile[],
    folders: [{ id: "fld_sub", name: "sub", parent_id: "fld_root" }] as { id: string; name: string; parent_id: string | null }[],
    /** Manifest answer per file name: issue a URL, skip it, or refuse it. */
    manifest: new Map<string, "skip" | "refuse">(),
    /** Commit refuses every file whose name is in here. */
    commitRefuse: new Set<string>(),
    maxConcurrent: 5 as number | null,
    inFlightSessions: 0,
    peakSessions: 0,
    deleted: [] as string[],
    committedNames: [] as string[],
    /** Body served for every download. */
    content: "server",
    /** Bodies received by version uploads, keyed by file id. */
    versionBodies: new Map<string, string>(),
};

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const p = url.pathname;
            if (p === "/api/sync/snapshot") {
                return Response.json({ ok: true, files: api.snapshotFiles, folders: api.folders, nextCursor: null, hasMore: false });
            }
            if (p === "/api/workspaces/ws_t") return Response.json({ ok: true, workspace: { default_region: "eu" } });
            if (p === "/api/workspaces/ws_t/upload-limits") return Response.json({ ok: true, max_concurrent_uploads: api.maxConcurrent });
            if (p === "/api/sync/manifest") {
                const body = await req.json() as { files: { relPath: string; name: string; size: number; folder_id: string | null }[] };
                const uploads = [];
                const refused = [];
                let skipped = 0;
                for (const f of body.files) {
                    const verdict = api.manifest.get(f.name);
                    if (verdict === "skip") { skipped++; continue; }
                    if (verdict === "refuse") { refused.push({ relPath: f.relPath, error: "Blocked file type" }); continue; }
                    uploads.push({
                        relPath: f.relPath, fileId: `new_${f.name}`, r2Key: `k/${f.name}`, name: f.name,
                        url: `http://localhost:${server.port}/put/${f.name}`, size: f.size, folderId: f.folder_id,
                        contentType: "text/plain", ext: ".txt",
                    });
                }
                return Response.json({ ok: true, uploads, skipped, refused, total: body.files.length });
            }
            if (p.startsWith("/put/")) return new Response(null, { status: 200 });
            if (p === "/api/sync/commit") {
                const body = await req.json() as { files: { file_id: string; name: string }[] };
                const refused = body.files.filter(f => api.commitRefuse.has(f.name))
                    .map(f => ({ file_id: f.file_id, error: "A file with this name already exists in this folder" }));
                for (const f of body.files) if (!api.commitRefuse.has(f.name)) api.committedNames.push(f.name);
                return Response.json({ ok: true, committed: body.files.length - refused.length, refused, committed_at: 500 });
            }
            if (p === "/api/upload/init") {
                api.inFlightSessions++;
                api.peakSessions = Math.max(api.peakSessions, api.inFlightSessions);
                const body = await req.json() as { file_id?: string };
                return Response.json({ ok: true, session_id: `s_${body.file_id}`, upload_url: `/api/upload/s_${body.file_id}`, resumable: null });
            }
            if (p.startsWith("/api/upload/s_")) {
                await Bun.sleep(30); // hold the session long enough to overlap
                const id = p.slice("/api/upload/s_".length);
                api.versionBodies.set(id, await req.text());
                api.inFlightSessions--;
                return Response.json({ ok: true, file: { id, version: 2, created_at: 600, size_bytes: 2 } });
            }
            if (p === "/api/sync/download-manifest") {
                const body = await req.json() as { file_ids: string[] };
                return Response.json({ ok: true, downloads: body.file_ids.map(id => ({ fileId: id, url: `http://localhost:${server.port}/content/${id}`, name: id, size: 6 })) });
            }
            if (p.startsWith("/content/")) return new Response(api.content);
            if (req.method === "DELETE" && p.startsWith("/api/files/")) {
                api.deleted.push(p.slice("/api/files/".length));
                return Response.json({ ok: true });
            }
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => server.stop(true));

let root: string;
let pair: SyncPair;
let client: DosyaClient;

beforeEach(() => {
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "dosya-eng-cfg-"));
    root = mkdtempSync(join(tmpdir(), "dosya-eng-root-"));
    pair = {
        id: "pr", local: root, remoteWorkspaceId: "ws_t", remoteFolderId: "fld_root",
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
    };
    client = new DosyaClient(`http://localhost:${server.port}`, "dos_test");
    api.snapshotFiles = [];
    api.manifest.clear();
    api.commitRefuse.clear();
    api.maxConcurrent = 5;
    api.inFlightSessions = 0;
    api.peakSessions = 0;
    api.deleted = [];
    api.committedNames = [];
    api.content = "server";
    api.versionBodies = new Map();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** sub/x{i}.txt, tracked as synced at remote id f_x{i}; the local copies were then edited. */
function editedTrackedFiles(n: number) {
    mkdirSync(join(root, "sub"), { recursive: true });
    const files: Record<string, SyncFileRecord> = {};
    for (let i = 1; i <= n; i++) {
        const rel = `sub/x${i}.txt`;
        writeFileSync(join(root, rel), "v2"); // same size as "v1": the name+size dedup case
        files[`f_x${i}`] = {
            remoteId: `f_x${i}`, remoteName: `x${i}.txt`, remoteFolderId: "fld_sub",
            remoteSize: 2, remoteUpdatedAt: 100, remoteVersion: 1,
            // The record predates the edit, so the local file reads as changed.
            localPath: rel, localSize: 2, localMtimeMs: 1, syncedAt: 100,
        };
    }
    saveState({ pairId: pair.id, lastFullSyncAt: 100, files, folders: {}, permanentFailures: {} });
}

const serverCopies = (n: number): SnapFile[] => Array.from({ length: n }, (_, k) => ({
    id: `f_x${k + 1}`, name: `x${k + 1}.txt`, size_bytes: 2, mime_type: null, folder_id: "fld_sub", updated_at: 100, current_version: 1,
}));

describe("issue 2: a refused or skipped upload never becomes a local delete", () => {
    it("reports a commit refusal and keeps the file tracked; the next run uploads the edit as a version", async () => {
        editedTrackedFiles(3);
        // Run 1 plans from a stale listing: the folder is there, the files are not.
        api.snapshotFiles = [];
        for (let i = 1; i <= 3; i++) api.commitRefuse.add(`x${i}.txt`);

        const r1 = await runCycle(client, pair, false);
        expect(r1.failures).toHaveLength(3);
        expect(r1.failures.every(f => f.error.includes("not committed"))).toBe(true);
        expect(r1.applied).toBe(0);
        // Nothing recorded under an id the server never created...
        const s1 = loadState(pair.id);
        expect(Object.keys(s1.files).sort()).toEqual(["f_x1", "f_x2", "f_x3"]);
        expect(Object.keys(s1.files).some(id => id.startsWith("new_"))).toBe(false);

        // Run 2: the listing has caught up and shows the server's (old) copies.
        api.snapshotFiles = serverCopies(3);
        const plan = await runCycle(client, pair, true);
        expect(plan.plan.map(a => a.kind)).toEqual(["upload-update", "upload-update", "upload-update"]);
        expect(plan.plan.some(a => a.kind === "delete-local")).toBe(false);

        const r2 = await runCycle(client, pair, false);
        expect(r2.failures).toEqual([]);
        expect(r2.applied).toBe(3);
        for (let i = 1; i <= 3; i++) expect(readFileSync(join(root, `sub/x${i}.txt`), "utf8")).toBe("v2");
        expect(api.deleted).toEqual([]);
    });

    it("reports a manifest skip for a tracked file instead of a clean run, and keeps it tracked", async () => {
        editedTrackedFiles(3);
        api.snapshotFiles = [];
        for (let i = 1; i <= 3; i++) api.manifest.set(`x${i}.txt`, "skip");

        const r1 = await runCycle(client, pair, false);
        expect(r1.failures).toHaveLength(3);
        expect(r1.failures[0].error).toContain("already has a file with this name and size");
        expect(Object.keys(loadState(pair.id).files).sort()).toEqual(["f_x1", "f_x2", "f_x3"]);

        api.snapshotFiles = serverCopies(3);
        const plan = await runCycle(client, pair, true);
        expect(plan.plan.every(a => a.kind === "upload-update")).toBe(true);
    });

    it("reports a manifest refusal per file", async () => {
        mkdirSync(join(root, "sub"), { recursive: true });
        writeFileSync(join(root, "sub/bad.exe"), "x");
        writeFileSync(join(root, "sub/ok.txt"), "x");
        api.manifest.set("bad.exe", "refuse");

        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([{ action: "upload-new sub/bad.exe", path: "sub/bad.exe", error: "Blocked file type" }]);
        expect(r.applied).toBe(1);
        expect(api.committedNames).toEqual(["ok.txt"]);
    });

    it("a brand-new file skipped as already present is pending, not done and not a hard failure", async () => {
        writeFileSync(join(root, "same.txt"), "x");
        api.manifest.set("same.txt", "skip");
        const r = await runCycle(client, pair, false);
        // Name and size alone do not prove the server holds these bytes: the
        // next run compares the two, so this run is partial, not ok.
        expect(r.failures).toHaveLength(1);
        expect(r.failures[0].pending).toBe(true);
        expect(cycleStatus(r)).toBe("partial");
    });
});

/** `n` synced files in the pair root, f0..f{n-1}, identical on both sides. */
function syncedRootFiles(n: number) {
    const files: Record<string, SyncFileRecord> = {};
    const snap: SnapFile[] = [];
    for (let i = 0; i < n; i++) {
        const rel = `f${i}.txt`;
        writeFileSync(join(root, rel), "abc");
        const st = statSync(join(root, rel));
        files[`r${i}`] = {
            remoteId: `r${i}`, remoteName: rel, remoteFolderId: "fld_root", remoteSize: 3, remoteUpdatedAt: 100, remoteVersion: 1,
            localPath: rel, localSize: 3, localMtimeMs: st.mtimeMs, syncedAt: 100,
        };
        snap.push({ id: `r${i}`, name: rel, size_bytes: 3, mime_type: null, folder_id: "fld_root", updated_at: 100, current_version: 1 });
    }
    saveState({ pairId: pair.id, lastFullSyncAt: 100, files, folders: {}, permanentFailures: {} });
    api.snapshotFiles = snap;
}

describe("issues 3 and 4: held-back deletions stay pending", () => {
    it("a mass local delete is held, reported, and NOT downloaded again on the next run", async () => {
        syncedRootFiles(20);
        for (let i = 0; i < 15; i++) rmSync(join(root, `f${i}.txt`));

        const r1 = await runCycle(client, pair, false);
        expect(r1.heldBack.count).toBe(15);
        expect(r1.heldBack.reason).toBe("mass-delete");
        expect(describeHeldBack(r1.heldBack, "0123456789ab")).toContain("--allow-deletes");
        expect(Object.keys(loadState(pair.id).files)).toHaveLength(20);

        const r2 = await runCycle(client, pair, true);
        expect(r2.plan.filter(a => a.kind === "download-new")).toEqual([]);
        expect(r2.heldBack.count).toBe(15);
        for (let i = 0; i < 15; i++) expect(existsSync(join(root, `f${i}.txt`))).toBe(false);
    });

    it("--allow-deletes applies them", async () => {
        syncedRootFiles(20);
        for (let i = 0; i < 15; i++) rmSync(join(root, `f${i}.txt`));
        await runCycle(client, pair, false); // held

        const r = await runCycle(client, pair, false, undefined, { allowMassDelete: true });
        expect(r.heldBack.count).toBe(0);
        expect(api.deleted.sort()).toEqual(Array.from({ length: 15 }, (_, i) => `r${i}`).sort());
    });

    it("a folder removed on the server is held, and its files are NOT uploaded again", async () => {
        syncedRootFiles(15);
        api.snapshotFiles = []; // the whole tree is gone on the server

        const r1 = await runCycle(client, pair, false);
        expect(r1.heldBack.count).toBe(15);
        const r2 = await runCycle(client, pair, true);
        expect(r2.plan.filter(a => a.kind === "upload-new")).toEqual([]);
        expect(api.committedNames).toEqual([]);
    });
});

describe("issue 9: upload sessions stay within the workspace cap", () => {
    it("never holds more sessions open than the workspace allows", async () => {
        syncedRootFiles(12);
        for (let i = 0; i < 12; i++) writeFileSync(join(root, `f${i}.txt`), "changed!");
        api.maxConcurrent = 3;

        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(r.applied).toBe(12);
        expect(api.peakSessions).toBeGreaterThan(0);
        expect(api.peakSessions).toBeLessThanOrEqual(3);
    });
});

describe("issues 5 and 6: a server rename never swallows a content change", () => {
    /** a.txt synced as r_a; the server has since renamed it to sub/b.txt. */
    function renamedOnServer(serverChanged: boolean) {
        writeFileSync(join(root, "a.txt"), "local1");
        const st = statSync(join(root, "a.txt"));
        saveState({
            pairId: pair.id, lastFullSyncAt: 100, folders: {}, permanentFailures: {},
            files: { r_a: {
                remoteId: "r_a", remoteName: "a.txt", remoteFolderId: "fld_root", remoteSize: 6, remoteUpdatedAt: 100, remoteVersion: 1,
                localPath: "a.txt", localSize: 6, localMtimeMs: st.mtimeMs, syncedAt: 100,
            } },
        });
        api.snapshotFiles = [{
            id: "r_a", name: "b.txt", size_bytes: 6, mime_type: null, folder_id: "fld_sub",
            updated_at: serverChanged ? 200 : 100, current_version: serverChanged ? 2 : 1,
        }];
    }

    it("rename + new server version: the local file is moved AND gets the new content (issue 5)", async () => {
        renamedOnServer(true);
        api.content = "server";
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(existsSync(join(root, "a.txt"))).toBe(false);
        expect(readFileSync(join(root, "sub/b.txt"), "utf8")).toBe("server");
        // Steady state afterwards: nothing left to do.
        expect((await runCycle(client, pair, true)).plan).toEqual([]);
    });

    it("rename + local edit: the edit is uploaded as a version and the file moved (issue 6)", async () => {
        renamedOnServer(false);
        writeFileSync(join(root, "a.txt"), "edited!");
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(api.versionBodies.get("r_a")).toBe("edited!");
        expect(readFileSync(join(root, "sub/b.txt"), "utf8")).toBe("edited!");
        expect(existsSync(join(root, "a.txt"))).toBe(false);
    });

    it("rename + both changed with keep-both: both versions survive", async () => {
        pair.conflictStrategy = "keep-both";
        renamedOnServer(true);
        writeFileSync(join(root, "a.txt"), "edited!");
        api.content = "server";
        const r = await runCycle(client, pair, false);
        expect(r.failures).toEqual([]);
        expect(readFileSync(join(root, "sub/b.txt"), "utf8")).toBe("server");
        expect(readFileSync(join(root, "a (conflicted copy).txt"), "utf8")).toBe("edited!");
    });
});
