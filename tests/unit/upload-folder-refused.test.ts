import { it, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
    // Makes every folder except the one named "sub", and takes every file.
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req): Promise<Response> {
            const { pathname } = new URL(req.url);
            if (pathname.endsWith("/upload-limits")) return Response.json({ ok: true });
            if (pathname === "/api/folders/batch") {
                const { folders } = await req.json() as { folders: { name: string; parent_id: string | null }[] };
                return Response.json({
                    ok: true,
                    folders: folders.filter((f) => f.name !== "sub").map((f) => ({ ...f, id: `fld_${f.name}` })),
                });
            }
            if (pathname === "/api/folders") {
                const { name } = await req.json() as { name: string };
                return Response.json({ ok: true, folder: { id: `fld_${name}` } });
            }
            if (pathname === "/api/upload/batch") {
                const manifest = JSON.parse(String((await req.formData()).get("manifest"))) as { files: { name: string; field: string }[] };
                return Response.json({
                    ok: true,
                    results: manifest.files.map((f, i) => ({ field: f.field, ok: true, fileId: `n${i}`, name: f.name, version: 1 })),
                });
            }
            return Response.json({ ok: false, error: `unhandled ${req.method} ${pathname}` }, { status: 404 });
        },
    });
    base = mkdtempSync(join(tmpdir(), "dosya-folder-refused-"));
});
afterAll(() => {
    server.stop(true);
    rmSync(base, { recursive: true, force: true });
});

it("says in its summary how many folders could not be created", async () => {
    const dir = join(base, "photos");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "top.txt"), "t");
    writeFileSync(join(dir, "sub", "x.txt"), "x");

    const run = await runCli(["upload", dir, "-w", "ws_t", "--recursive"], {
        DOSYA_API_BASE: `http://127.0.0.1:${server.port}`,
        DOSYA_API_KEY: "dos_test",
    });

    expect(run.stdout).toContain("1 folder(s) could not be created");
    expect(run.exitCode).toBe(1);
});
