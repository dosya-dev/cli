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
import { exitCodeFor, jsonErrorBody, targetFailureOutcome, EXIT } from "../../src/output";
import { MaintenanceError, ApiError, AuthError } from "../../src/errors";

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

describe("commands that work target by target (rm, star, unstar)", () => {
    const paused = () => new MaintenanceError("cli", null, { retry_after: 60 });
    const f = (target: string) => ({ target, error: "x" });

    it("a paused service exits 75, even when other targets failed differently or succeeded", () => {
        expect(targetFailureOutcome([f("a")], [paused()], 0).exitCode).toBe(EXIT.TEMPFAIL);
        expect(targetFailureOutcome([f("a"), f("b")], [new ApiError("nope", 404), paused()], 3).exitCode).toBe(EXIT.TEMPFAIL);
        const json = targetFailureOutcome([f("a"), f("b")], [new ApiError("nope", 404), paused()], 0).json;
        expect(json).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled", surface: "cli", retry_after: 60 });
        expect(String(json.error)).toContain("b: x");
    });

    it("keeps a shared code when nothing succeeded, else 1", () => {
        const auth = () => new AuthError("dead key", 401);
        expect(targetFailureOutcome([f("a"), f("b")], [auth(), auth()], 0).exitCode).toBe(EXIT.AUTH);
        expect(targetFailureOutcome([f("a"), f("b")], [auth(), auth()], 1).exitCode).toBe(EXIT.ERROR);
        expect(targetFailureOutcome([f("a"), f("b")], [auth(), new ApiError("nope", 404)], 0).exitCode).toBe(EXIT.ERROR);
        // A failure the CLI decided itself (no thrown error) is a plain 1.
        expect(targetFailureOutcome([f("/")], [undefined], 0)).toEqual({
            exitCode: EXIT.ERROR, json: { ok: false, error: "/: x", exit_code: EXIT.ERROR },
        });
    });

    for (const shape of ["paused-code", "paused-error_code"] as const) {
        const commands: [string, string[]][] = [
            ["rm --force", ["rm", "file_x", "--force"]],
            ["rm --permanent --force", ["rm", "file_x", "file_y", "--permanent", "--force"]],
            ["star", ["star", "file_x"]],
            ["unstar", ["unstar", "file_x", "file_y"]],
        ];
        for (const [name, args] of commands) {
            it(`${name} exits 75 while paused (${shape === "paused-code" ? "code" : "error_code"})`, async () => {
                mode = shape;
                const r = await cli(...args);
                expect(r.exitCode).toBe(75);
            });
        }
    }

    for (const [name, args, countKey] of [["rm", ["rm", "file_x", "--force"], "deleted"], ["star", ["star", "file_x"], "count"], ["unstar", ["unstar", "file_x"], "count"]] as const) {
        it(`${name} --json while paused prints the standard failure object and keeps failures`, async () => {
            const r = await cli(...args, "--json");
            expect(r.exitCode).toBe(75);
            const out = JSON.parse(r.stdout);
            expect(out).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled", [countKey]: 0 });
            expect(typeof out.error).toBe("string");
            expect(out.failures).toHaveLength(1);
            expect(out.failures[0]).toMatchObject({ error: expect.stringContaining("maintenance") });
        });
    }

    it("rm --json for a file the server does not have exits 1 with the standard fields", async () => {
        mode = "not-found";
        const r = await cli("rm", "file_x", "--force", "--json");
        expect(r.exitCode).toBe(1);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 1, deleted: 0 });
    });
});

/**
 * Every other command that collects failures target by target: reads still
 * answer (so the command gets as far as its per-target writes), every write
 * is refused because the service is paused.
 */
describe("commands that work target by target (mv, trash, download -r, upload -r)", () => {
    let writes: ReturnType<typeof Bun.serve>;
    let wdir: string;
    let out: string;

    beforeAll(() => {
        writes = Bun.serve({
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                if (req.method === "GET") {
                    if (url.pathname === "/api/files" && url.searchParams.get("deleted") === "1") {
                        return Response.json({
                            ok: true,
                            files: [{ id: "file_x", name: "a.txt", size_bytes: 1, deleted_at: 1 }],
                            folders: [],
                            pagination: { page: 1, total_pages: 1 },
                        });
                    }
                    if (url.pathname === "/api/sync/snapshot") {
                        return Response.json({
                            files: [
                                { id: "file_1", name: "one.txt", size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1 },
                                { id: "file_2", name: "two.txt", size_bytes: 1, mime_type: null, folder_id: null, updated_at: 1, current_version: 1 },
                            ],
                            folders: [], hasMore: false,
                        });
                    }
                    return Response.json({ ok: true });
                }
                return Response.json(
                    { ok: false, error: "The dosya CLI is paused for maintenance.", code: "surface_disabled", surface: "cli", message: null, retry_after: 60 },
                    { status: 503 },
                );
            },
        });
    });
    afterAll(() => writes.stop(true));
    beforeEach(() => {
        wdir = mkdtempSync(join(tmpdir(), "dosya-jsonerr-tree-"));
        writeFileSync(join(wdir, "one.txt"), "1");
        writeFileSync(join(wdir, "two.txt"), "2");
        out = mkdtempSync(join(tmpdir(), "dosya-jsonerr-out-"));
    });
    afterEach(() => {
        rmSync(wdir, { recursive: true, force: true });
        rmSync(out, { recursive: true, force: true });
    });

    const run = (...args: string[]) => runCli(args, { DOSYA_API_BASE: `http://localhost:${writes.port}`, DOSYA_API_KEY: "dos_test" });

    const commands: [string, () => string[], string][] = [
        ["mv", () => ["mv", "file_x", "file_y", "fld_dest"], "moved"],
        ["trash restore", () => ["trash", "restore", "file_x", "-w", "ws_t"], "restored"],
        ["trash empty", () => ["trash", "empty", "-w", "ws_t", "--force"], "purged"],
        ["download -r", () => ["download", "-r", "ws_t:", "-o", out], "downloaded"],
        ["upload -r --contents", () => ["upload", "-r", wdir, "-w", "ws_t", "--contents"], "uploaded"],
    ];

    for (const [name, args, countKey] of commands) {
        it(`${name} exits 75 while paused`, async () => {
            const r = await run(...args());
            expect(r.exitCode).toBe(75);
        });

        it(`${name} --json while paused prints the standard failure object and keeps failures`, async () => {
            const r = await run(...args(), "--json");
            expect(r.exitCode).toBe(75);
            const body = JSON.parse(r.stdout);
            expect(body).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled", surface: "cli", retry_after: 60, [countKey]: 0 });
            expect(typeof body.error).toBe("string");
            expect(body.failures.length).toBeGreaterThan(0);
            expect(body.failures[0]).toMatchObject({ error: expect.stringContaining("maintenance") });
        });
    }

    it("upload -r that has to create its folder first exits 75 with the standard fields", async () => {
        const r = await run("upload", "-r", wdir, "-w", "ws_t", "--json");
        expect(r.exitCode).toBe(75);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled" });
    });

    it("upload -r does not resend a paused batch file by file", async () => {
        let posts = 0;
        const counting = Bun.serve({
            port: 0,
            fetch(req) {
                if (req.method !== "GET") posts++;
                return writes.fetch(req);
            },
        });
        try {
            const r = await runCli(["upload", "-r", wdir, "-w", "ws_t", "--contents"], { DOSYA_API_BASE: `http://localhost:${counting.port}`, DOSYA_API_KEY: "dos_test" });
            expect(r.exitCode).toBe(75);
            expect(posts).toBe(1);
        } finally {
            counting.stop(true);
        }
    });

    it("a target that is simply not there still exits 1 (trash restore)", async () => {
        const r = await run("trash", "restore", "nothing-like-this", "-w", "ws_t", "--json");
        expect(r.exitCode).toBe(1);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exit_code: 1, restored: 0 });
    });
});
