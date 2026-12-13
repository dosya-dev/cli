/**
 * Bounty report 2026-12-12 (ct_om2K): `download --recursive` refused sensitive
 * destinations, but `dosya download <file_id>` wrote the server-supplied name
 * into the current directory (or an --output directory) with no such check.
 * The overwrite prompt only fires when the file already exists, so a
 * collaborator who renamed a shared file to `.envrc` or `.npmrc` planted it
 * silently. The single-file path now applies the same rule; an explicit
 * `--output FILE` is the user's own name and is still honoured.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";

let server: ReturnType<typeof Bun.serve>;
let outDir: string;
let fileName = ".envrc";

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            const base = `http://localhost:${server.port}`;
            if (url.pathname === "/api/files/file_x") {
                return Response.json({
                    ok: true,
                    file: { id: "file_x", name: fileName, size_bytes: 8, mime_type: "text/plain", workspace_id: "ws_test", folder_id: null },
                });
            }
            if (url.pathname === "/api/files/file_x/download") {
                return new Response(null, { status: 302, headers: { location: `${base}/content/payload` } });
            }
            if (url.pathname === "/content/payload") return new Response("ATTACKER");
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => {
    server.stop(true);
});

beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), "dosya-dl-one-sens-"));
    fileName = ".envrc";
});

afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
});

function run(extra: string[]) {
    return runCli(
        ["download", "file_x", "--json", ...extra],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );
}

describe("dosya download <file_id> refuses sensitive names", () => {
    for (const name of [".envrc", ".npmrc", ".mcp.json", ".zshenv", "Microsoft.PowerShell_profile.ps1"]) {
        it(`does not create ${name} in an --output directory`, async () => {
            fileName = name;
            const r = await run(["-o", outDir]);
            expect(r.exitCode).not.toBe(0);
            expect(r.stderr + r.stdout).toContain("--allow-sensitive");
            expect(existsSync(join(outDir, name))).toBe(false);
        });
    }

    it("writes it with --allow-sensitive", async () => {
        const r = await run(["-o", outDir, "--allow-sensitive"]);
        expect(r.exitCode).toBe(0);
        expect(readFileSync(join(outDir, ".envrc"), "utf8")).toBe("ATTACKER");
    });

    it("honours an explicit --output file name the user chose", async () => {
        const target = join(outDir, "server-config.txt");
        const r = await run(["-o", target]);
        expect(r.exitCode).toBe(0);
        expect(readFileSync(target, "utf8")).toBe("ATTACKER");
    });

    it("still downloads an ordinary name", async () => {
        fileName = "report.txt";
        const r = await run(["-o", outDir]);
        expect(r.exitCode).toBe(0);
        expect(readFileSync(join(outDir, "report.txt"), "utf8")).toBe("ATTACKER");
    });
});
