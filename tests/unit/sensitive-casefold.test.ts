/**
 * Unicode case-folding aliases of protected names.
 *
 * A case-insensitive APFS volume compares names with full Unicode case
 * folding, so `.ſsh` (long s), `.ßh` (sharp s folds to "ss") and
 * `.conﬁg` (the "fi" ligature) open `.ssh` and `.config`. Comparing with
 * toLowerCase() let those spellings through every guard that uses
 * sensitiveDownloadPathReason: `download -r`, single-file download and sync.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { sensitiveDownloadPathReason, foldName } from "../../src/sync/sensitive-path";
import { sensitiveSyncPathReason } from "../../src/sync/sensitive-sync";

/** [folder or null, file name] as the server would list them. */
const ALIASES: [string | null, string][] = [
    [".ſsh", "config"],                // long s
    [".ßh", "authorized_keys"],        // sharp s -> "ss"
    [null, ".zſhrc"],                  // long s in a file name
    [".conﬁg", "x.conf"],              // "fi" ligature
    [".vſcode", "tasks.json"],         // long s
];
const relOf = ([folder, name]: [string | null, string]) => (folder ? `${folder}/${name}` : name);

describe("case folding", () => {
    it("folds the way a case-insensitive APFS volume does", () => {
        expect(foldName(".ſsh")).toBe(".ssh");
        expect(foldName(".ßh")).toBe(".ssh");
        expect(foldName(".ẞh")).toBe(".ssh"); // capital sharp s
        expect(foldName(".conﬁg")).toBe(".config");
        expect(foldName("ﬂag")).toBe("flag");
        expect(foldName("Kube")).toBe("kube"); // Kelvin sign
        expect(foldName("Café")).toBe("café"); // NFC
    });

    it("refuses every alias as a path, and as a folder being created", () => {
        for (const a of ALIASES) expect(sensitiveDownloadPathReason(relOf(a)), JSON.stringify(relOf(a))).not.toBeNull();
        for (const p of [".ẞh/authorized_keys", ".Kube/config", ".gitﬁ/x", ".ſsh"]) {
            // `.gitﬁ` folds to `.gitfi`, which is not protected.
            if (p.startsWith(".git")) expect(sensitiveDownloadPathReason(p)).toBeNull();
            else expect(sensitiveDownloadPathReason(p, { directory: true }), JSON.stringify(p)).not.toBeNull();
        }
    });

    it("leaves ordinary names that merely contain these letters alone", () => {
        for (const p of ["straße/notes.txt", "ﬁle.txt", "Groß/.env.example", "ſome/readme.md"]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });

    it("covers the newly listed configuration and startup names", () => {
        for (const p of [
            ".hgrc", "repo/.hg/hgrc", ".nvim.lua", ".nvimrc", ".ipython/profile_default/startup/x.py",
            ".julia/config/startup.jl", ".codex/config.toml", ".gemini/settings.json", ".windsurf/rules.md",
            "opencode.json", ".opencode/x.json", ".pythonrc", ".pythonrc.py", ".xonshrc", ".zsh/.zshrc",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });
});

describe("sync gate", () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), "dosya-fold-sync-")); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it("refuses every alias, with and without an existing target folder", () => {
        for (const a of ALIASES) expect(sensitiveSyncPathReason(root, relOf(a)), relOf(a)).not.toBeNull();
        mkdirSync(join(root, ".ssh"));
        mkdirSync(join(root, ".config"));
        for (const a of ALIASES) expect(sensitiveSyncPathReason(root, relOf(a)), relOf(a)).not.toBeNull();
    });
});

let server: ReturnType<typeof Bun.serve>;
let outDir: string;
let singleName = ALIASES[2][1];

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            const base = `http://localhost:${server.port}`;
            if (url.pathname === "/api/sync/snapshot") {
                const folders = ALIASES.filter(a => a[0]).map((a, i) => ({ id: `fo_${i}`, name: a[0]!, parent_id: null }));
                return Response.json({
                    ok: true,
                    files: [
                        ...ALIASES.map((a, i) => ({
                            id: `file_${i}`, name: a[1], size_bytes: 6, mime_type: null,
                            folder_id: a[0] ? folders.find(f => f.name === a[0])!.id : null, updated_at: 1, current_version: 1,
                        })),
                        { id: "file_ok", name: "notes.txt", size_bytes: 2, mime_type: null, folder_id: null, updated_at: 1, current_version: 1 },
                    ],
                    folders, nextCursor: null, hasMore: false,
                });
            }
            if (url.pathname === "/api/sync/download-manifest") {
                return Response.json({
                    ok: true,
                    downloads: [
                        ...ALIASES.map((a, i) => ({ fileId: `file_${i}`, url: `${base}/content/marker`, name: a[1], size: 6 })),
                        { fileId: "file_ok", url: `${base}/content/ok`, name: "notes.txt", size: 2 },
                    ],
                });
            }
            if (url.pathname === "/api/files/file_one") {
                return Response.json({ ok: true, file: { id: "file_one", name: singleName, size_bytes: 6, mime_type: "text/plain" } });
            }
            if (url.pathname === "/api/files/file_one/download") {
                return new Response(null, { status: 302, headers: { location: `${base}/content/marker` } });
            }
            if (url.pathname === "/content/marker") return new Response("MARKER");
            if (url.pathname === "/content/ok") return new Response("ok");
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => { server.stop(true); });
beforeEach(() => { outDir = mkdtempSync(join(tmpdir(), "dosya-fold-dl-")); singleName = ALIASES[2][1]; });
afterEach(() => { rmSync(outDir, { recursive: true, force: true }); });

const env = () => ({ DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("download --recursive", () => {
    for (const existing of [false, true]) {
        it(`refuses every alias${existing ? " into an existing .ssh folder" : ""}`, async () => {
            if (existing) mkdirSync(join(outDir, ".ssh"));
            const { stdout, exitCode } = await runCli(["download", "--recursive", "ws_test", "-o", outDir, "--json"], env());
            const out = JSON.parse(stdout);
            expect(out.downloaded).toBe(1);
            expect(out.failures).toHaveLength(ALIASES.length);
            for (const f of out.failures) expect(f.error).toContain("--allow-sensitive");
            expect(exitCode).not.toBe(0);
            // Nothing but notes.txt (and the pre-existing, still empty .ssh).
            expect(readdirSync(outDir).sort()).toEqual(existing ? [".ssh", "notes.txt"] : ["notes.txt"]);
            if (existing) expect(readdirSync(join(outDir, ".ssh"))).toEqual([]);
        });
    }
});

describe("single-file download", () => {
    for (const [folder, name] of ALIASES) {
        // A single download lands only the leaf name; the folder aliases are
        // covered by testing their folder name as a file name.
        const leaf = folder ?? name;
        it(`refuses ${JSON.stringify(leaf)}`, async () => {
            singleName = leaf;
            const { exitCode, stdout, stderr } = await runCli(["download", "file_one", "-o", outDir, "--json"], env());
            expect(exitCode).not.toBe(0);
            expect(stdout + stderr).toContain("--allow-sensitive");
            expect(existsSync(join(outDir, leaf))).toBe(false);
            expect(readdirSync(outDir)).toEqual([]);
        });
    }
});
