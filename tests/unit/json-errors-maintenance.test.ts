/**
 * Failure output a script can rely on:
 * - a paused surface (HTTP 503, code "surface_disabled") exits 75 from every
 *   command, including the ones that catch their own errors;
 * - with --json, every failure also prints {"ok": false, "error", ...} on
 *   stdout, so the caller never parses an empty document.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { exitCodeFor, jsonErrorBody, EXIT } from "../../src/output";
import { MaintenanceError, ApiError } from "../../src/errors";

let server: ReturnType<typeof Bun.serve>;
let mode: "paused-code" | "paused-error_code" | "not-found" = "paused-code";
let dir: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch() {
            if (mode === "not-found") return Response.json({ ok: false, error: "File not found" }, { status: 404 });
            const key = mode === "paused-code" ? "code" : "error_code";
            return Response.json(
                { ok: false, error: "The dosya CLI is paused for maintenance.", [key]: "surface_disabled", surface: "cli", message: null, retry_after: 60 },
                { status: 503 },
            );
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dosya-jsonerr-"));
    writeFileSync(join(dir, "a.txt"), "a");
    mode = "paused-code";
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cli = (...args: string[]) => runCli(args, { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("exit code mapping", () => {
    it("maps a paused surface to 75 wherever it is caught", () => {
        expect(exitCodeFor(new MaintenanceError("cli", null, {}))).toBe(EXIT.TEMPFAIL);
    });

    it("builds the --json failure object", () => {
        expect(jsonErrorBody("nope", 1)).toEqual({ ok: false, error: "nope", exit_code: 1 });
        expect(jsonErrorBody("slots", 1, new ApiError("slots", 400, "concurrent_upload_limit")))
            .toEqual({ ok: false, error: "slots", exit_code: 1, code: "concurrent_upload_limit" });
        expect(jsonErrorBody("paused", 75, new MaintenanceError("cli", null, { retry_after: 60 })))
            .toEqual({ ok: false, error: "paused", exit_code: 75, code: "surface_disabled", surface: "cli", retry_after: 60 });
    });
});

describe("a paused surface exits 75", () => {
    for (const shape of ["paused-code", "paused-error_code"] as const) {
        const commands: [string, () => string[]][] = [
            ["verify", () => ["verify", dir, "ws_t:"]],
            ["ls", () => ["ls", "-w", "ws_t"]],
            ["upload", () => ["upload", join(dir, "a.txt"), "-w", "ws_t"]],
            ["download", () => ["download", "file_x", "-o", dir]],
        ];
        for (const [name, args] of commands) {
            it(`${name} (${shape === "paused-code" ? "code" : "error_code"})`, async () => {
                mode = shape;
                const r = await cli(...args());
                expect(r.exitCode).toBe(75);
            });
        }
    }

    it("with --json, prints the failure object on stdout", async () => {
        const r = await cli("verify", dir, "ws_t:", "--json");
        expect(r.exitCode).toBe(75);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled" });
    });
});

describe("--json failures print JSON on stdout", () => {
    it("upload of a missing file", async () => {
        const r = await cli("upload", join(dir, "missing.txt"), "-w", "ws_t", "--json");
        expect(r.exitCode).toBe(1);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 1 });
        expect(JSON.parse(r.stdout).error).toContain("File not found");
    });

    it("download the server refuses", async () => {
        mode = "not-found";
        const r = await cli("download", "file_x", "-o", dir, "--json");
        expect(r.exitCode).not.toBe(0);
        const out = JSON.parse(r.stdout);
        expect(out.ok).toBe(false);
        expect(out.exit_code).toBe(r.exitCode);
    });

    it("verify with a usage error", async () => {
        const r = await cli("verify", "--json");
        expect(r.exitCode).toBe(EXIT.USAGE);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: EXIT.USAGE });
    });

    it("without --json, stdout stays empty and the message goes to stderr", async () => {
        const r = await cli("upload", join(dir, "missing.txt"), "-w", "ws_t");
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("File not found");
    });
});
