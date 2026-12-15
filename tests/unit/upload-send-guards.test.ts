/**
 * `dosya upload` must not report success for bytes that may not be the file:
 * - single PUT: the SHA-256 is taken between two identity checks, a server
 *   hash_mismatch is a "changed during upload" failure, and the identity is
 *   checked again after the PUT;
 * - batch door: each entry carries the SHA-256 of the bytes actually sent, a
 *   file that changed while it was read is left out of the manifest and
 *   failed, and a per-entry hash_mismatch is a failure.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { uploadBatch, type BatchFile } from "../../src/batch-upload";
import type { FileProgress } from "../../src/progress";
import { runCli } from "../helpers";

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dosya-sendguard-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("dosya upload, single PUT", () => {
    let server: ReturnType<typeof Bun.serve>;
    /** What the PUT handler does once it has the body. */
    let onPut: (body: Uint8Array, headers: Headers) => Response | undefined = () => undefined;
    let puts = 0;
    let stored: Uint8Array | null = null;
    let filePath = "";

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            async fetch(req) {
                const p = new URL(req.url).pathname;
                if (p.endsWith("/upload-limits")) return Response.json({ ok: true });
                if (p === "/api/upload/init") {
                    const size = (await req.json() as { file_size: number }).file_size;
                    return Response.json({ ok: true, session_id: "upl_ws_t_1", upload_url: "/api/upload/upl_ws_t_1", file_name: "doc.txt", file_size: size, resumable: null });
                }
                if (p === "/api/upload/upl_ws_t_1" && req.method === "PUT") {
                    puts++;
                    const body = new Uint8Array(await req.arrayBuffer());
                    const refused = onPut(body, req.headers);
                    if (refused) return refused;
                    // Like a server that does not check the digest: whatever
                    // arrived is stored.
                    stored = body;
                    return Response.json({ ok: true, file: { id: "file_1", name: "doc.txt", size_bytes: body.byteLength, version: 1 } });
                }
                return Response.json({ ok: false, error: "not found" }, { status: 404 });
            },
        });
    });
    afterAll(() => server.stop(true));
    beforeEach(() => {
        puts = 0;
        stored = null;
        onPut = () => undefined;
        filePath = join(dir, "doc.txt");
        writeFileSync(filePath, "version one of the document");
    });

    const upload = (...extra: string[]) => runCli(
        ["upload", filePath, "-w", "ws_t", ...extra],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );

    it("an untouched file succeeds, with the SHA-256 of its bytes", async () => {
        let header = null as string | null;
        onPut = (_b, h) => { header = h.get("x-dosya-sha256"); return undefined; };
        const r = await upload("--json");
        expect(r.exitCode).toBe(0);
        expect(header).toBe(sha("version one of the document"));
        expect(JSON.parse(r.stdout).file.id).toBe("file_1");
    });

    it("a same-length rewrite during the PUT is a failure, not exit 0", async () => {
        // The rewrite lands while the request is in flight; the server stores
        // what it got without checking the digest.
        onPut = () => { writeFileSync(filePath, "VERSION TWO OF THE DOCUMENT"); return undefined; };
        const r = await upload("--json");
        expect(stored).not.toBeNull();
        expect(readFileSync(filePath, "utf8")).toHaveLength("version one of the document".length);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain("changed while it was being uploaded");
        expect(r.stderr).toContain("may not match the file");
        const out = JSON.parse(r.stdout);
        expect(out.ok).toBe(false);
        expect(out.exit_code).toBe(r.exitCode);
        // Not a transport blip: sending it again would not be any truer.
        expect(puts).toBe(1);
    });

    it("a server hash_mismatch is the changed-during-upload failure and is not retried", async () => {
        onPut = () => Response.json({ ok: false, error: "hash_mismatch" }, { status: 400 });
        const r = await upload();
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain("changed while it was being uploaded");
        expect(r.stderr).toContain("Nothing was stored");
        expect(puts).toBe(1);
    });
});

/** A DosyaClient stand-in that parses the multipart body like the server does. */
function fakeClient(reply: (fd: FormData) => { ok: boolean; status: number; data: unknown }) {
    const seen: { formData?: FormData } = {};
    const client = {
        async request(_path: string, opts: { rawBody: ReadableStream; headers: Record<string, string> }) {
            const res = new Response(opts.rawBody, { headers: { "content-type": opts.headers["Content-Type"] } });
            const fd = await res.formData();
            seen.formData = fd;
            const r = reply(fd);
            return { ok: r.ok, status: r.status, data: r.data, headers: new Headers() };
        },
    };
    return { client: client as never, seen };
}

/** A ticket that runs `onBytes` once the encoder has handed over the file's bytes. */
function ticket(onBytes: () => void): FileProgress {
    let done = false;
    return {
        update() { if (!done) { done = true; onBytes(); } },
        finish() {},
        clear() {},
        createTransform() { throw new Error("unused"); },
    };
}

/** Answers ok for every manifest entry whose bytes match its digest, hash_mismatch otherwise. */
async function checkingReply(fd: FormData) {
    const manifest = JSON.parse(fd.get("manifest") as string) as { files: { field: string; sha256?: string }[] };
    const results = [];
    for (const e of manifest.files) {
        const bytes = new Uint8Array(await (fd.get(e.field) as Blob).arrayBuffer());
        results.push(e.sha256 === sha(bytes)
            ? { field: e.field, ok: true, fileId: `file_${e.field}`, version: 1 }
            : { field: e.field, ok: false, error: "hash_mismatch" });
    }
    return results;
}

describe("dosya upload, batch door", () => {
    const files = (...names: string[]): BatchFile[] => names.map(n => {
        const path = join(dir, n);
        writeFileSync(path, `contents of ${n}`);
        return { path, name: n, folderId: null, size: `contents of ${n}`.length };
    });

    it("each entry carries the SHA-256 of the bytes that were sent", async () => {
        const batch = files("a.txt", "b.txt");
        let fd: FormData | undefined;
        const client = {
            async request(_p: string, opts: { rawBody: ReadableStream; headers: Record<string, string> }) {
                fd = await new Response(opts.rawBody, { headers: { "content-type": opts.headers["Content-Type"] } }).formData();
                return { ok: true, status: 200, data: { ok: true, results: await checkingReply(fd) }, headers: new Headers() };
            },
        };
        const outcomes = await uploadBatch(client as never, "ws_1", batch, null, 1000);
        const manifest = JSON.parse(fd!.get("manifest") as string);
        expect(manifest.files.map((f: { sha256: string }) => f.sha256)).toEqual([sha("contents of a.txt"), sha("contents of b.txt")]);
        expect(outcomes.every(o => o.ok)).toBe(true);
    });

    it("a file rewritten (same length) while it is read is left out and failed; the rest land", async () => {
        const batch = files("a.txt", "b.txt");
        let fd: FormData | undefined;
        const client = {
            async request(_p: string, opts: { rawBody: ReadableStream; headers: Record<string, string> }) {
                fd = await new Response(opts.rawBody, { headers: { "content-type": opts.headers["Content-Type"] } }).formData();
                return { ok: true, status: 200, data: { ok: true, results: await checkingReply(fd) }, headers: new Headers() };
            },
        };
        const outcomes = await uploadBatch(
            client as never, "ws_1", batch,
            (name) => ticket(() => { if (name === "a.txt") writeFileSync(batch[0].path, "CONTENTS OF A.TXT"); }),
            1000,
        );
        const manifest = JSON.parse(fd!.get("manifest") as string);
        expect(manifest.files.map((f: { field: string }) => f.field)).toEqual(["f1"]);
        expect(outcomes[0].ok).toBe(false);
        expect(outcomes[0].error).toContain("changed while it was being uploaded");
        expect(outcomes[0].error).toContain("Nothing was stored");
        expect(outcomes[1]).toMatchObject({ ok: true, fileId: "file_f1" });
    });

    it("when every file changed, nothing is committed and each is a failure (no throw, no fallback)", async () => {
        const batch = files("only.txt");
        let requested = false;
        const client = {
            async request(_p: string, opts: { rawBody: ReadableStream; headers: Record<string, string> }) {
                requested = true;
                // Reading the body fails: the encoder refuses to finish it.
                await new Response(opts.rawBody, { headers: { "content-type": opts.headers["Content-Type"] } }).formData();
                return { ok: true, status: 200, data: { ok: true, results: [] }, headers: new Headers() };
            },
        };
        const outcomes = await uploadBatch(
            client as never, "ws_1", batch,
            () => ticket(() => writeFileSync(batch[0].path, "CONTENTS OF ONLY.TXT")),
            1000,
        );
        expect(requested).toBe(true);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0].ok).toBe(false);
        expect(outcomes[0].error).toContain("changed while it was being uploaded");
    });

    it("a per-entry hash_mismatch is a failed file, not a success", async () => {
        const batch = files("a.txt", "b.txt");
        const { client } = fakeClient(() => ({
            ok: true, status: 200,
            data: { ok: true, results: [
                { field: "f0", ok: false, error: "hash_mismatch" },
                { field: "f1", ok: true, fileId: "file_b", version: 1 },
            ] },
        }));
        const outcomes = await uploadBatch(client, "ws_1", batch, null, 1000);
        expect(outcomes[0].ok).toBe(false);
        expect(outcomes[0].error).toContain("do not match the checksum");
        expect(outcomes[1]).toMatchObject({ ok: true, fileId: "file_b" });
    });
});

describe("dosya upload -r, batch door end to end", () => {
    let server: ReturnType<typeof Bun.serve>;
    let mismatchField: string | null = null;
    let sawSha = 0;

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            async fetch(req) {
                const p = new URL(req.url).pathname;
                if (req.method === "GET") return Response.json({ ok: true });
                if (p === "/api/upload/batch") {
                    const fd = await req.formData();
                    const manifest = JSON.parse(fd.get("manifest") as string) as { files: { field: string; name: string; sha256?: string }[] };
                    const results = [];
                    for (const e of manifest.files) {
                        if (e.sha256) sawSha++;
                        const bytes = new Uint8Array(await (fd.get(e.field) as Blob).arrayBuffer());
                        const ok = e.field !== mismatchField && e.sha256 === sha(bytes);
                        results.push(ok
                            ? { field: e.field, ok: true, fileId: `file_${e.name}`, name: e.name, version: 1 }
                            : { field: e.field, ok: false, error: "hash_mismatch" });
                    }
                    return Response.json({ ok: true, results });
                }
                return Response.json({ ok: false, error: "not found" }, { status: 404 });
            },
        });
    });
    afterAll(() => server.stop(true));
    beforeEach(() => {
        mismatchField = null;
        sawSha = 0;
        writeFileSync(join(dir, "one.txt"), "1");
        writeFileSync(join(dir, "two.txt"), "22");
    });

    const run = () => runCli(
        ["upload", "-r", dir, "-w", "ws_t", "--contents", "--json"],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );

    it("sends a SHA-256 for every file and succeeds when they match", async () => {
        const r = await run();
        expect(r.exitCode).toBe(0);
        expect(sawSha).toBe(2);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, uploaded: 2, failed: 0 });
    });

    it("a hash_mismatch entry fails the run", async () => {
        mismatchField = "f0";
        const r = await run();
        expect(r.exitCode).toBe(1);
        const out = JSON.parse(r.stdout);
        expect(out).toMatchObject({ ok: false, exit_code: 1, uploaded: 1, failed: 1 });
        expect(out.failures[0].error).toContain("do not match the checksum");
    });
});
