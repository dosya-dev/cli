/**
 * `dosya upload -r` uploads what it can, and never calls a run complete that
 * left files out: a file the workspace refuses, or a folder that cannot be
 * read, is named on stderr (also with --quiet), counted in the summary, and
 * makes the exit code 1, the code of a run in which a file failed. Links and
 * special files are counted too, and do not make a run fail.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { walkDir } from "../../src/commands/upload";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const isRoot = process.getuid?.() === 0; // root reads a folder of mode 0 anyway

const fake = {
    limits: {} as Record<string, unknown>,
    onDosya: {} as Record<string, string>,
    uploaded: [] as string[],
    refuseBatch: null as Response | null,
};
let server: ReturnType<typeof Bun.serve>;
let base: string;
let dir: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req): Promise<Response> {
            const { pathname } = new URL(req.url);
            if (pathname.endsWith("/upload-limits")) return Response.json({ ok: true, ...fake.limits });
            if (pathname === "/api/sync/snapshot") {
                return Response.json({
                    ok: true, folders: [], nextCursor: null, hasMore: false,
                    files: Object.entries(fake.onDosya).map(([name, body], i) => ({
                        id: `f${i}`, name, size_bytes: body.length, mime_type: null, folder_id: null, updated_at: 1,
                        current_version: 1, content_hash: sha(body), hash_status: "ok",
                    })),
                });
            }
            if (pathname === "/api/folders/batch") {
                const { folders } = await req.json() as { folders: { name: string; parent_id: string | null }[] };
                return Response.json({ ok: true, folders: folders.map(f => ({ ...f, id: `fld_${f.name}` })) });
            }
            if (pathname === "/api/upload/batch") {
                if (fake.refuseBatch) return fake.refuseBatch.clone();
                const manifest = JSON.parse(String((await req.formData()).get("manifest"))) as { files: { name: string; field: string }[] };
                fake.uploaded.push(...manifest.files.map(f => f.name));
                return Response.json({ ok: true, results: manifest.files.map((f, i) => ({ field: f.field, ok: true, fileId: `n${i}`, name: f.name, version: 1 })) });
            }
            return Response.json({ ok: false, error: `unhandled ${req.method} ${pathname}` }, { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dosya-up-"));
    dir = join(base, "photos ü");
    Object.assign(fake, { limits: { blocked_extensions: ".exe" }, onDosya: {}, uploaded: [], refuseBatch: null });
});
afterEach(() => {
    try { chmodSync(join(dir, "locked"), 0o755); } catch { /* most tests have none */ }
    rmSync(base, { recursive: true, force: true });
});

function tree(files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
    }
}
const upload = (...flags: string[]) => runCli(["upload", dir, "-r", "--contents", "-w", "ws_t", ...flags], {
    XDG_CONFIG_HOME: join(base, "xdg"), DOSYA_API_BASE: `http://127.0.0.1:${server.port}`, DOSYA_API_KEY: "dos_test",
});

describe("upload -r with files the workspace refuses", () => {
    it("counts them, names them on stderr and exits 1", async () => {
        tree({ "a.txt": "a", "tool.exe": "x", "sub/other.exe": "x" });
        const r = await upload();
        expect(fake.uploaded).toEqual(["a.txt"]);
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toContain("Done. 1 uploaded, 0 failed, 2 refused");
        expect(r.stderr).toContain("tool.exe: File type .exe is not allowed in this workspace");
        expect(r.stderr).toContain("other.exe");
    });

    it("says so with --quiet too", async () => {
        tree({ "a.txt": "a", "tool.exe": "x" });
        const r = await upload("--quiet");
        expect(fake.uploaded).toEqual(["a.txt"]);
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("tool.exe: File type .exe is not allowed in this workspace");
    });

    it("lists the first ten and counts the rest", async () => {
        tree({ "a.txt": "a", ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`t${i}.exe`, "x"])) });
        const r = await upload("--quiet");
        expect(r.exitCode).toBe(1);
        expect(r.stderr.match(/\.exe:/g)?.length).toBe(10);
        expect(r.stderr).toContain("15 more");
    });

    it("does not end well either when everything else is already on dosya", async () => {
        tree({ "a.txt": "a", "tool.exe": "x" });
        fake.onDosya = { "a.txt": "a" };
        const r = await upload("--skip-existing");
        expect(fake.uploaded).toEqual([]);
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toContain("Nothing new to upload, 1 refused");
    });

    it("keeps the exit code of a refused key when no file got through", async () => {
        tree({ "a.txt": "a", "tool.exe": "x" });
        fake.refuseBatch = Response.json({ ok: false, error: "Invalid API key" }, { status: 401 });
        const r = await upload();
        expect(r.exitCode).toBe(3);
        expect(r.stdout).toContain("0 uploaded, 1 failed, 1 refused");
    });

    it("still uploads nothing and exits 2 with --json, and when every file is refused", async () => {
        tree({ "a.txt": "a", "tool.exe": "x" });
        const json = await upload("--json");
        expect(json.exitCode).toBe(2);
        expect(JSON.parse(json.stdout)).toEqual({
            ok: false, error: "files_rejected",
            rejected: [{ name: join(dir, "tool.exe"), reason: "File type .exe is not allowed in this workspace" }],
        });
        fake.limits = { allowed_extensions: ".pdf" };
        const all = await upload();
        expect(all.exitCode).toBe(2);
        expect(all.stderr).toContain("Every file was refused by this workspace's upload rules.");
        expect(fake.uploaded).toEqual([]);
    });
});

describe("upload -r with folders and files it cannot take", () => {
    it.skipIf(isRoot)("uploads the rest when a folder cannot be read, says which, and exits 1", async () => {
        tree({ "a.txt": "a", "locked/b.txt": "b", "open/c.txt": "c" });
        chmodSync(join(dir, "locked"), 0);
        const r = await upload();
        expect(fake.uploaded.sort()).toEqual(["a.txt", "c.txt"]);
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toContain("Done. 2 uploaded, 0 failed, 1 folder(s) could not be read");
        expect(r.stderr).toContain(join(dir, "locked"));
        const quiet = await upload("--quiet");
        expect(quiet.exitCode).toBe(1);
        expect(quiet.stderr).toContain(join(dir, "locked"));
    });

    it.skipIf(isRoot)("uploads nothing with --json when a folder cannot be read", async () => {
        tree({ "a.txt": "a", "locked/b.txt": "b" });
        chmodSync(join(dir, "locked"), 0);
        const r = await upload("--json");
        expect(r.exitCode).toBe(1);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 1, error: expect.stringContaining("locked") });
        expect(fake.uploaded).toEqual([]);
    });

    it.skipIf(isRoot)("does not call a folder empty that it could not read", async () => {
        tree({ "locked/b.txt": "b" });
        chmodSync(join(dir, "locked"), 0);
        const r = await upload();
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("could not be read");
        expect(r.stderr).not.toContain("empty");
        chmodSync(join(dir, "locked"), 0o755);
        chmodSync(dir, 0);
        try {
            const top = await upload();
            expect(top.exitCode).toBe(1);
            expect(top.stderr).toContain(dir);
        } finally {
            chmodSync(dir, 0o755);
        }
    });

    it("counts links and special files, which alone are no failure", async () => {
        tree({ "a.txt": "a" });
        writeFileSync(join(base, "elsewhere.txt"), "x");
        symlinkSync(join(base, "elsewhere.txt"), join(dir, "link.txt"));
        symlinkSync(base, join(dir, "folder link"));
        const r = await upload();
        expect(fake.uploaded).toEqual(["a.txt"]);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Done. 1 uploaded, 0 failed, 2 link(s) or special file(s) left out");
    });

    it("says nothing extra when nothing was left out", async () => {
        tree({ "a.txt": "a", "sub/b.txt": "b" });
        const r = await upload();
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("Done. 2 uploaded, 0 failed.\n");
        expect(r.stderr).toBe("");
        fake.onDosya = { "a.txt": "a" };
        rmSync(join(dir, "sub"), { recursive: true });
        const again = await upload("--skip-existing");
        expect(again.exitCode).toBe(0);
        expect(again.stdout).toContain("Done. Nothing new to upload.\n");
    });

    it("prints only JSON with --json when the files may not fit", async () => {
        tree({ "a.txt": "aaaa" });
        fake.limits = { storage_remaining_bytes: 1 };
        const r = await upload("--json");
        expect(r.exitCode).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, uploaded: 1 });
    });
});

describe("walkDir", () => {
    it.skipIf(isRoot)("goes on past a folder it cannot list, but not when it is the first one", () => {
        tree({ "a.txt": "a", "locked/b.txt": "b", "z/c.txt": "c" });
        chmodSync(join(dir, "locked"), 0);
        const { files, skipped, unreadable } = walkDir(dir);
        expect(files.map(f => f.slice(dir.length + 1)).sort()).toEqual(["a.txt", join("z", "c.txt")]);
        expect(skipped).toEqual([]);
        expect(unreadable.map(u => u.path)).toEqual([join(dir, "locked")]);
        expect(() => walkDir(join(dir, "locked"))).toThrow("EACCES");
    });
});
