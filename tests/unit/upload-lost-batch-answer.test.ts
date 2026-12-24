// `dosya upload -r` sends small files many at a time. When the answer to such a
// batch is lost the files may all be stored, and sending them again would store
// every one a second time, as a new version with the same content. So it looks
// at what is there first. A server without that route, or one that refuses the
// batch, has stored nothing: then the files go one by one, without a look.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

interface Stored { id: string; name: string; folder: string | null; hash: string; size: number; version: number }
let stored: Stored[] = [];
let requests: string[] = [];
/** How many files of the batch are stored, and what is answered then. */
let batch: { stores: number; answer: "cut" | number } = { stores: Infinity, answer: 200 };
let listing: "ok" | "cut short" | number = "ok";
let uploadOnly = false;

function store(name: string, folder: string | null, bytes: Uint8Array): Stored {
    const at = stored.find(f => f.name === name && f.folder === folder);
    if (at) {
        Object.assign(at, { hash: sha(bytes), size: bytes.byteLength, version: at.version + 1 });
        return at;
    }
    const f = { id: `file_${stored.length + 1}`, name, folder, hash: sha(bytes), size: bytes.byteLength, version: 1 };
    stored.push(f);
    return f;
}

let server: ReturnType<typeof Bun.serve>;
let base: string;
let dir: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req, srv): Promise<Response> {
            const url = new URL(req.url);
            const path = url.pathname;
            if (path.endsWith("/upload-limits")) return Response.json({ ok: true });
            requests.push(`${req.method} ${path}`);
            if (path === "/api/folders/batch") {
                const { folders } = await req.json() as { folders: { name: string; parent_id: string | null }[] };
                return Response.json({ ok: true, folders: folders.map(f => ({ ...f, id: `fld_${f.name}` })) });
            }
            if (path === "/api/upload/batch") {
                const form = await req.formData();
                const { files } = JSON.parse(String(form.get("manifest"))) as { files: { name: string; field: string; folder_id: string | null }[] };
                const done = [];
                for (const f of files.slice(0, batch.stores)) {
                    const s = store(f.name, f.folder_id, new Uint8Array(await (form.get(f.field) as File).arrayBuffer()));
                    done.push({ field: f.field, ok: true, fileId: s.id, name: f.name, version: s.version });
                }
                if (batch.answer === "cut") {
                    // The connection ends without a word.
                    srv.timeout(req, 1);
                    await Bun.sleep(30_000);
                }
                if (batch.answer !== 200) return Response.json({ ok: false, error: "No" }, { status: batch.answer as number });
                return Response.json({ ok: true, results: done });
            }
            if (path === "/api/sync/snapshot") {
                if (typeof listing === "number") return Response.json({ ok: false, error: "No list" }, { status: listing });
                return Response.json({
                    ok: true, folders: [], nextCursor: null, hasMore: listing === "cut short",
                    files: stored.map(f => ({
                        id: f.id, name: f.name, size_bytes: f.size, mime_type: null, folder_id: f.folder, updated_at: 1,
                        current_version: f.version, content_hash: f.hash,
                    })),
                });
            }
            if (path === "/api/upload/file") {
                const name = url.searchParams.get("file_name")!;
                const folder = url.searchParams.get("folder_id");
                const headers = { "X-Dosya-Upload": "1" };
                if (uploadOnly && stored.some(f => f.name === name && f.folder === folder)) {
                    return Response.json({ ok: false, error: "This key cannot replace files" }, { status: 403, headers });
                }
                const f = store(name, folder, await req.bytes());
                return Response.json({ ok: true, file: { id: f.id, name, size_bytes: f.size, version: f.version } }, { status: 201, headers });
            }
            return Response.json({ ok: false, error: `unhandled ${req.method} ${path}` }, { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dosya-lost-"));
    dir = join(base, "notes");
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (const [name, body] of Object.entries({ "a.txt": "aa", "b.txt": "bb", "empty.txt": "", "sub/a.txt": "deeper" })) writeFileSync(join(dir, name), body);
    stored = [];
    requests = [];
    batch = { stores: Infinity, answer: 200 };
    listing = "ok";
    uploadOnly = false;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const upload = (...flags: string[]) => runCli(["upload", dir, "-r", "--contents", "-w", "ws_t", ...flags], {
    XDG_CONFIG_HOME: join(base, "xdg"), DOSYA_API_BASE: `http://127.0.0.1:${server.port}`, DOSYA_API_KEY: "dos_test",
});
const count = (path: string) => requests.filter(r => r.endsWith(path)).length;
const versions = () => stored.map(f => `${f.folder ?? ""}/${f.name} v${f.version}`).sort();
const ONCE = ["/a.txt v1", "/b.txt v1", "/empty.txt v1", "fld_sub/a.txt v1"];

describe("a batch whose answer is lost", () => {
    for (const answer of [502, "cut"] as const) {
        it(`stores nothing a second time (${answer})`, async () => {
            batch.answer = answer;
            const r = await upload("--json");
            expect(versions()).toEqual(ONCE);
            expect(r.exitCode).toBe(0);
            const said = JSON.parse(r.stdout);
            expect(said).toMatchObject({ ok: true, uploaded: 4, failed: 0 });
            expect(said.files.map((f: { file: { id: string } }) => f.file.id).sort()).toEqual(stored.map(f => f.id).sort());
            expect(count("/api/upload/file")).toBe(0);
        });
    }

    it("sends only what is missing when a part of it was stored", async () => {
        batch = { stores: 2, answer: 500 };
        const r = await upload();
        expect(versions()).toEqual(ONCE);
        expect(count("/api/upload/file")).toBe(2);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Done. 4 uploaded, 0 failed");
    });

    it("sends a file whose older content is there", async () => {
        store("a.txt", null, new TextEncoder().encode("xx"));
        batch = { stores: 0, answer: 500 };
        expect((await upload()).exitCode).toBe(0);
        expect(stored.find(f => f.name === "a.txt" && !f.folder)).toMatchObject({ hash: sha("aa"), version: 2 });
    });

    for (const why of ["cut short", 500] as const) {
        it(`sends nothing blindly and does not end well when it cannot look (${why})`, async () => {
            batch.answer = 502;
            listing = why;
            const r = await upload();
            expect(versions()).toEqual(ONCE);
            expect(count("/api/upload/file")).toBe(0);
            expect(r.exitCode).toBe(1);
            expect(r.stderr).toContain("may already be stored. Run the same command with --skip-existing to finish.");
        });
    }

    it("with a key that may only upload, sends again and says what a refusal can mean", async () => {
        batch = { stores: 1, answer: 502 };
        listing = 403;
        uploadOnly = true;
        const r = await upload();
        expect(versions()).toEqual(ONCE);
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toContain("Done. 3 uploaded, 1 failed");
        expect(r.stderr).toContain("This key cannot replace files. This file may already be stored: the answer to the first try was lost.");
    });
});

describe("a batch the server refuses", () => {
    for (const status of [400, 404, 405, 413]) {
        it(`goes file by file without a look at the list (${status})`, async () => {
            batch = { stores: 0, answer: status };
            const r = await upload();
            expect(versions()).toEqual(ONCE);
            expect(count("/api/sync/snapshot")).toBe(0);
            expect(count("/api/upload/file")).toBe(4);
            expect(r.exitCode).toBe(0);
            expect(r.stderr).not.toContain("may already be stored");
        });
    }
});
