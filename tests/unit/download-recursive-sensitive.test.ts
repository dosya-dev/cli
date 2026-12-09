import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";

/**
 * Bounty report 2026-12-09: `download --recursive` refused to overwrite an
 * existing file, but anyone who can add files to the workspace also picks NEW
 * names. `.ssh/authorized_keys` or `.vscode/tasks.json` usually do not exist,
 * so a recursive download into a home or project directory planted them.
 * They are now refused unless --allow-sensitive.
 */

describe("sensitiveDownloadPathReason", () => {
    it("flags code-running and access-granting destinations", () => {
        for (const p of [
            ".ssh/authorized_keys",
            ".SSH/authorized_keys",
            ".ssh./authorized_keys",
            ".vscode/tasks.json",
            ".git/hooks/post-checkout",
            "project/.git/config",
            ".config/autostart/evil.desktop",
            "Library/LaunchAgents/x.plist",
            "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.lnk",
            ".bashrc",
            "home/.zshrc",
            ".envrc",
            ".npmrc",
            ".gitconfig",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });

    it("leaves ordinary files and lookalikes alone", () => {
        for (const p of [
            "report.pdf",
            ".env",
            ".gitignore",
            "docs/.github-notes.md",
            "ssh/authorized_keys.txt",
            "photos/.DS_Store",
            "autostart/readme.txt",
            "music/.config-backup/a.txt",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });
});

let server: ReturnType<typeof Bun.serve>;
let outDir: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/api/sync/snapshot") {
                return Response.json({
                    ok: true,
                    files: [
                        { id: "file_ak", name: "authorized_keys", size_bytes: 8, mime_type: null, folder_id: "fo_ssh", updated_at: 1, current_version: 1 },
                        { id: "file_tasks", name: "tasks.json", size_bytes: 8, mime_type: null, folder_id: "fo_vscode", updated_at: 1, current_version: 1 },
                        { id: "file_ok", name: "notes.txt", size_bytes: 2, mime_type: null, folder_id: null, updated_at: 1, current_version: 1 },
                    ],
                    folders: [
                        { id: "fo_ssh", name: ".ssh", parent_id: null },
                        { id: "fo_vscode", name: ".vscode", parent_id: null },
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            if (url.pathname === "/api/sync/download-manifest") {
                const base = `http://localhost:${server.port}`;
                return Response.json({
                    ok: true,
                    downloads: [
                        { fileId: "file_ak", url: `${base}/content/payload`, name: "authorized_keys", size: 8 },
                        { fileId: "file_tasks", url: `${base}/content/payload`, name: "tasks.json", size: 8 },
                        { fileId: "file_ok", url: `${base}/content/ok`, name: "notes.txt", size: 2 },
                    ],
                });
            }
            if (url.pathname === "/content/payload") return new Response("ATTACKER");
            if (url.pathname === "/content/ok") return new Response("ok");
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => {
    server.stop(true);
});

beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), "dosya-dl-sens-"));
});

afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
});

function run(extra: string[]) {
    return runCli(
        ["download", "--recursive", "ws_test", "-o", outDir, "--json", ...extra],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );
}

describe("download --recursive refuses sensitive destinations", () => {
    it("does not create .ssh/authorized_keys or .vscode/tasks.json, and says how to allow them", async () => {
        const { stdout, exitCode } = await run([]);
        const out = JSON.parse(stdout);

        expect(existsSync(join(outDir, ".ssh", "authorized_keys"))).toBe(false);
        expect(existsSync(join(outDir, ".vscode", "tasks.json"))).toBe(false);
        // The directories are not even created.
        expect(existsSync(join(outDir, ".ssh"))).toBe(false);
        expect(readFileSync(join(outDir, "notes.txt"), "utf8")).toBe("ok");
        expect(out.downloaded).toBe(1);
        expect(out.failures.map((f: { file: string }) => f.file).sort()).toEqual([".ssh/authorized_keys", ".vscode/tasks.json"]);
        for (const f of out.failures) expect(f.error).toContain("--allow-sensitive");
        expect(exitCode).not.toBe(0);
    });

    it("--force alone does not lift the refusal", async () => {
        const { stdout } = await run(["--force"]);
        expect(existsSync(join(outDir, ".ssh", "authorized_keys"))).toBe(false);
        expect(JSON.parse(stdout).downloaded).toBe(1);
    });

    it("writes them with --allow-sensitive", async () => {
        const { stdout, exitCode } = await run(["--allow-sensitive"]);
        expect(readFileSync(join(outDir, ".ssh", "authorized_keys"), "utf8")).toBe("ATTACKER");
        expect(JSON.parse(stdout)).toMatchObject({ ok: true, downloaded: 3, failures: [] });
        expect(exitCode).toBe(0);
    });
});
