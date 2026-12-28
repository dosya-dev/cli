/**
 * Bounty report 2026-12-28: the single-file and --zip downloads could replace
 * an existing local file without --force or a prompt.
 *
 *  - A planted resume sidecar and part file made `loadState` report a resume,
 *    and a resume skipped `confirmOverwrite` entirely: the final rename then
 *    put remote content over an existing file, deterministically, no race.
 *  - The overwrite decision was only ever taken BEFORE the network waits. A
 *    file that appeared at the output name during the fetch (or during the
 *    server's zip build) was renamed over without anyone having consented.
 *
 * Consent is now asked whether or not a resume is in progress, and the commit
 * rename re-checks the no-clobber rule: without --force, a file that appeared
 * during the download refuses the commit and the part is discarded.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";

const REMOTE = "REMOTE!!"; // 8 bytes, matches size_bytes below

let server: ReturnType<typeof Bun.serve>;
let outDir: string;
/** When set, the content/zip handler creates this file before answering. */
let appearAt: string | null = null;

/** The 22-byte end-of-central-directory record of a zip claiming one entry. */
function zipTail(): ArrayBuffer {
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, 1, true);
    e.setUint16(10, 1, true);
    return e.buffer;
}

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            const base = `http://localhost:${server.port}`;
            if (url.pathname === "/api/files/file_x") {
                return Response.json({
                    ok: true,
                    file: { id: "file_x", name: "report.txt", size_bytes: REMOTE.length, mime_type: "text/plain", workspace_id: "ws_test", folder_id: null, current_version: 1, content_hash: null },
                });
            }
            if (url.pathname === "/api/files/file_x/download") {
                return new Response(null, { status: 302, headers: { location: `${base}/content` } });
            }
            if (url.pathname === "/content") {
                // After every pre-fetch check ran, before the bytes land.
                if (appearAt) writeFileSync(appearAt, "VICTIM-ORIGINAL");
                return new Response(REMOTE);
            }
            if (url.pathname === "/api/files/download-zip") {
                if (appearAt) writeFileSync(appearAt, "VICTIM-ORIGINAL");
                return new Response(zipTail(), { headers: { "content-type": "application/zip" } });
            }
            return Response.json({ ok: false, error: `no route ${url.pathname}` }, { status: 404 });
        },
    });
});

afterAll(() => {
    server.stop(true);
});

beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), "dosya-dl-consent-"));
    appearAt = null;
});

afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
});

function run(args: string[]) {
    return runCli(
        ["download", ...args, "--json"],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );
}

/** The attacker's sidecar: exactly what saveState would have written. */
function plantResume(outputPath: string): void {
    writeFileSync(`${outputPath}.dosya-part`, "REMO");
    writeFileSync(`${outputPath}.dosya-download`, JSON.stringify({
        fileId: "file_x", totalSize: REMOTE.length, outputPath, connections: 1,
        segments: [{ index: 0, start: 0, end: REMOTE.length - 1, bytesWritten: 4, done: false }],
    }));
}

describe("overwrite consent is never waived (bounty report 2026-12-28)", () => {
    it("a planted resume sidecar does not skip the overwrite refusal", async () => {
        const out = join(outDir, "report.txt");
        writeFileSync(out, "VICTIM-ORIGINAL");
        plantResume(out);

        const res = await run(["file_x", "-o", out]);
        expect(res.exitCode).not.toBe(0);
        expect(res.stdout + res.stderr).toContain("already exists");
        expect(readFileSync(out, "utf8")).toBe("VICTIM-ORIGINAL");
    });

    it("the same planted resume with --force still downloads (consent given)", async () => {
        const out = join(outDir, "report.txt");
        writeFileSync(out, "VICTIM-ORIGINAL");
        plantResume(out);

        const res = await run(["file_x", "-o", out, "--force"]);
        expect(res.exitCode).toBe(0);
        expect(readFileSync(out, "utf8")).toBe(REMOTE);
    });

    it("a sidecar naming another output file is never resumed from", async () => {
        const out = join(outDir, "report.txt");
        writeFileSync(out, "VICTIM-ORIGINAL");
        plantResume(out);
        const state = JSON.parse(readFileSync(`${out}.dosya-download`, "utf8"));
        state.outputPath = join(outDir, "elsewhere.txt");
        writeFileSync(`${out}.dosya-download`, JSON.stringify(state));

        const res = await run(["file_x", "-o", out]);
        expect(res.exitCode).not.toBe(0);
        expect(readFileSync(out, "utf8")).toBe("VICTIM-ORIGINAL");
    });

    it("a file that appears at the name during the fetch is not replaced", async () => {
        const out = join(outDir, "report.txt");
        appearAt = out;

        const res = await run(["file_x", "-o", out]);
        expect(res.exitCode).not.toBe(0);
        expect(res.stdout + res.stderr).toContain("created while the download ran");
        expect(readFileSync(out, "utf8")).toBe("VICTIM-ORIGINAL");
        // the part file was discarded, not left to confuse the next run
        expect(readdirSync(outDir)).toEqual(["report.txt"]);
    });

    it("with --force a file that appears during the fetch is replaced", async () => {
        const out = join(outDir, "report.txt");
        appearAt = out;

        const res = await run(["file_x", "-o", out, "--force"]);
        expect(res.exitCode).toBe(0);
        expect(readFileSync(out, "utf8")).toBe(REMOTE);
    });

    it("a zip that appears at the name during the server build is not replaced", async () => {
        const out = join(outDir, "bundle.zip");
        appearAt = out;

        const res = await run(["--zip", "file_x", "-o", out]);
        expect(res.exitCode).not.toBe(0);
        expect(res.stdout + res.stderr).toContain("created while the download ran");
        expect(readFileSync(out, "utf8")).toBe("VICTIM-ORIGINAL");
        expect(existsSync(`${out}.dosya-part`)).toBe(false);
    });
});
