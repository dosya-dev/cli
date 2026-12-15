/**
 * Sync upload integrity on the paths that do not go through `dosya upload`:
 * - new small files (manifest, presigned PUT, commit) send the SHA-256 of the
 *   exact bytes PUT with the commit, and a commit refusal for a hash that
 *   does not match is a changed-during-upload failure;
 * - a single-request upload whose file only had its change time moved
 *   (an extended attribute, a permission flip) is checked by its bytes, as
 *   multipart uploads are: same bytes succeed, other bytes fail;
 * - a resume file an older CLI wrote has its server session aborted, with
 *   the same one notice `dosya upload` prints.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, chmodSync, utimesSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { DosyaClient } from "../../src/client";
import {
    SyncRemote, ChangedAfterUploadError, contentStillMatches, commitBatches, COMMIT_BATCH_FILES, COMMIT_BATCH_BYTES,
    type UploadItem,
} from "../../src/sync/remote";
import { FileChangedDuringUploadError, fileIdentity, makeSidecar, saveUploadSession, type ResumableInfo } from "../../src/multipart";

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

const fake = {
    puts: new Map<string, string>(),
    commits: [] as { file_id: string; sha256?: string }[][],
    /** file ids the commit refuses with this error */
    refuse: new Map<string, string>(),
    /** Single-request PUT: called before the body is checked and stored. */
    onPut: null as null | (() => void),
    /** Whether the single-request PUT checks X-Dosya-Sha256. */
    checkHash: true,
    singlePuts: [] as string[],
    deletes: [] as string[],
    inits: 0,
};

let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const p = new URL(req.url).pathname;
            if (p === "/api/workspaces/ws_t") return Response.json({ ok: true, workspace: { default_region: "eu" } });
            if (p === "/api/sync/manifest") {
                const body = await req.json() as { files: { relPath: string; name: string; size: number; folder_id: string | null }[] };
                const uploads = body.files.map((f, i) => ({
                    relPath: f.relPath, fileId: `f_${f.name}_${i}`, r2Key: `k/${f.name}`, name: f.name, url: `${base}/put/f_${f.name}_${i}`,
                    size: f.size, folderId: f.folder_id, contentType: "text/plain", ext: ".txt",
                }));
                return Response.json({ ok: true, uploads, skipped: 0, refused: [] });
            }
            if (p.startsWith("/put/")) {
                fake.puts.set(p.slice(5), await req.text());
                return new Response(null, { status: 200 });
            }
            if (p === "/api/sync/commit") {
                const body = await req.json() as { files: { file_id: string; sha256?: string }[] };
                fake.commits.push(body.files);
                const refused = body.files.filter(f => fake.refuse.has(f.file_id)).map(f => ({ file_id: f.file_id, error: fake.refuse.get(f.file_id)! }));
                return Response.json({ ok: true, committed: body.files.length - refused.length, refused, committed_at: 1234 });
            }
            if (p === "/api/upload/init") {
                fake.inits++;
                return Response.json({ ok: true, session_id: "upl_ws_t_new", upload_url: "/api/upload/upl_ws_t_new", resumable: null });
            }
            if (req.method === "DELETE" && p.startsWith("/api/upload/")) {
                fake.deletes.push(p);
                return Response.json({ ok: true });
            }
            if (req.method === "PUT" && p === "/api/upload/upl_ws_t_new") {
                const text = await req.text();
                fake.singlePuts.push(text);
                fake.onPut?.();
                const declared = req.headers.get("x-dosya-sha256");
                if (fake.checkHash && declared !== sha(text)) {
                    return Response.json({ ok: false, error: "hash_mismatch" }, { status: 400 });
                }
                return Response.json({ ok: true, file: { id: "file_1", version: 2, created_at: 99, size_bytes: Buffer.byteLength(text) } });
            }
            return new Response("not found", { status: 404 });
        },
    });
    base = `http://localhost:${server.port}`;
});
afterAll(() => server.stop(true));

let dir: string;
let cfgHome: string;
let remote: SyncRemote;

beforeEach(() => {
    cfgHome = mkdtempSync(join(tmpdir(), "dosya-sch-cfg-"));
    process.env.XDG_CONFIG_HOME = cfgHome;
    dir = mkdtempSync(join(tmpdir(), "dosya-sch-"));
    remote = new SyncRemote(new DosyaClient(base, "dos_test"), "ws_t");
    Object.assign(fake, { puts: new Map(), commits: [], refuse: new Map(), onPut: null, checkHash: true, singlePuts: [], deletes: [], inits: 0 });
});
afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cfgHome, { recursive: true, force: true });
});

function item(name: string, body: string): UploadItem {
    const localPath = join(dir, name);
    writeFileSync(localPath, body);
    return { relPath: name, name, size: Buffer.byteLength(body), folderId: null, localPath };
}

/** Change only the change time: a permission flip and back, no byte written. */
function touchMetadata(p: string): void {
    chmodSync(p, 0o600);
    chmodSync(p, 0o644);
}

describe("new small files (manifest, PUT, commit)", () => {
    it("send the SHA-256 of the bytes PUT with each commit entry", async () => {
        const a = item("a.txt", "alpha");
        const b = item("b.txt", "bravo bravo");
        const errors: string[] = [];

        const r = await remote.uploadNew([a, b], { onError: (rel, e) => errors.push(`${rel}: ${e.message}`) });

        expect(errors).toEqual([]);
        expect(r.committed).toBe(2);
        const sent = new Map(fake.commits[0].map(f => [f.file_id, f.sha256]));
        for (const [id, body] of fake.puts) expect(sent.get(id)).toBe(sha(body));
        expect([...sent.values()].sort()).toEqual([sha("alpha"), sha("bravo bravo")].sort());
    });

    it("a commit refused with hash_mismatch is a changed-during-upload failure and is not recorded as uploaded", async () => {
        const a = item("a.txt", "alpha");
        const b = item("b.txt", "bravo");
        fake.refuse.set("f_a.txt_0", "hash_mismatch");
        const errors = new Map<string, Error>();

        const r = await remote.uploadNew([a, b], { onError: (rel, e) => errors.set(rel, e) });

        expect(r.files.map(f => f.relPath)).toEqual(["b.txt"]);
        expect(errors.get("a.txt")).toBeInstanceOf(FileChangedDuringUploadError);
        expect(errors.get("a.txt")!.message).toContain("changed while it was being uploaded");
        expect(errors.has("b.txt")).toBe(false);
    });

    it("a file whose size changed since the scan is not PUT and fails", async () => {
        const a = item("a.txt", "alpha");
        writeFileSync(a.localPath, "alpha, longer now");
        const errors = new Map<string, Error>();

        const r = await remote.uploadNew([a], { onError: (rel, e) => errors.set(rel, e) });

        expect(r.committed).toBe(0);
        expect(fake.puts.size).toBe(0);
        expect(errors.get("a.txt")).toBeInstanceOf(FileChangedDuringUploadError);
    });

    it("rounds are split by file count and by bytes", () => {
        const many = Array.from({ length: COMMIT_BATCH_FILES + 1 }, () => ({ size: 1 }));
        expect(commitBatches(many).map(b => b.length)).toEqual([COMMIT_BATCH_FILES, 1]);
        const half = COMMIT_BATCH_BYTES / 2;
        expect(commitBatches([{ size: half }, { size: half }, { size: 1 }]).map(b => b.length)).toEqual([2, 1]);
        // One file over the bound still goes, on its own.
        expect(commitBatches([{ size: COMMIT_BATCH_BYTES + 1 }, { size: 1 }]).map(b => b.length)).toEqual([1, 1]);
        expect(commitBatches([])).toEqual([]);
    });
});

describe("contentStillMatches", () => {
    it("no change, a metadata-only change with the same bytes, and a hidden same-size rewrite", async () => {
        const p = join(dir, "x.bin");
        writeFileSync(p, "aaaa");
        utimesSync(p, 1_700_000_000, 1_700_000_000);
        const h = sha("aaaa");
        const before = fileIdentity(p);
        expect(await contentStillMatches(p, before, fileIdentity(p), h)).toBeNull();

        await Bun.sleep(5);
        touchMetadata(p);
        expect(await contentStillMatches(p, before, fileIdentity(p), h)).toBeNull();

        await Bun.sleep(5);
        writeFileSync(p, "bbbb");
        utimesSync(p, 1_700_000_000, 1_700_000_000);
        expect(await contentStillMatches(p, before, fileIdentity(p), h)).toBe("its contents changed");

        writeFileSync(p, "longer");
        expect(await contentStillMatches(p, before, fileIdentity(p), h)).toContain("its size went from");
    });
});

describe("single-request sync uploads and the change time", () => {
    it("only the change time moved during the PUT: the bytes are the same, so it succeeds", async () => {
        const a = item("a.txt", "single put body");
        fake.onPut = () => touchMetadata(a.localPath);

        const r = await remote.uploadVersion(a.localPath, a.name, a.size, "text/plain", "file_1", null);

        expect(r.fileId).toBe("file_1");
        expect(fake.singlePuts).toEqual(["single put body"]);
    });

    it("a same-size rewrite with the modification time put back is still a failure", async () => {
        const a = item("a.txt", "AAAAAAAA");
        utimesSync(a.localPath, 1_700_000_000, 1_700_000_000);
        fake.onPut = () => {
            writeFileSync(a.localPath, "BBBBBBBB");
            utimesSync(a.localPath, 1_700_000_000, 1_700_000_000);
        };

        const err = await remote.uploadVersion(a.localPath, a.name, a.size, "text/plain", "file_1", null).catch(e => e);

        expect(err).toBeInstanceOf(ChangedAfterUploadError);
        expect(err.message).toContain("its contents changed");
    });
});

describe("a resume file written by an older CLI, in sync", () => {
    const resumable = (id: string): ResumableInfo => ({
        part_size: 10, total_parts: 1,
        part_upload_url: `/api/upload/${id}/part`, complete_url: `/api/upload/${id}/complete`, status_url: `/api/upload/${id}/status`,
    });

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

    it("aborts its server session, prints one notice and uploads through a new session", async () => {
        const a = item("a.txt", "resume me");
        const dest = { workspace_id: "ws_t", folder_id: null, file_id: "file_1", file_name: "a.txt" };
        const sc = makeSidecar(a.localPath, "upl_ws_t_old", a.size, resumable("upl_ws_t_old"), dest) as unknown as Record<string, unknown>;
        delete sc.ctime_ns;
        delete sc.ino;
        saveUploadSession(a.localPath, sc as never);

        const { result, stderr } = await captureStderr(() => remote.uploadVersion(a.localPath, a.name, a.size, "text/plain", "file_1", null));

        expect(result.fileId).toBe("file_1");
        expect(fake.deletes).toEqual(["/api/upload/upl_ws_t_old"]);
        expect(fake.inits).toBe(1);
        expect(stderr.split("\n").filter(l => l.includes("older version of the dosya CLI"))).toHaveLength(1);
        expect(existsSync(`${a.localPath}.dosya-upload`)).toBe(false);
    });

    it("a malformed session id in it is never put in a URL", async () => {
        const a = item("a.txt", "resume me");
        const dest = { workspace_id: "ws_t", folder_id: null, file_id: "file_1", file_name: "a.txt" };
        const sc = makeSidecar(a.localPath, "upl_ws_t_old", a.size, resumable("upl_ws_t_old"), dest) as unknown as Record<string, unknown>;
        delete sc.ctime_ns;
        delete sc.ino;
        sc.session_id = "../../api/files/file_x";
        saveUploadSession(a.localPath, sc as never);

        await captureStderr(() => remote.uploadVersion(a.localPath, a.name, a.size, "text/plain", "file_1", null));

        expect(fake.deletes).toEqual([]);
        expect(fake.inits).toBe(1);
    });
});
