/**
 * Security report 2026-12-13 (ct_PpEl): Bun loaded DOSYA_API_BASE from a
 * cloned repository's .env, and `dosya whoami` sent the key stored by
 * `dosya auth login` to the repository author's host. The release binaries
 * are now built with --no-compile-autoload-dotenv/--no-compile-autoload-bunfig,
 * and independently of that, a STORED key only ever goes back to the
 * api_base it was saved with. A key given via DOSYA_API_KEY or --key still
 * goes wherever DOSYA_API_BASE points, which is how scripts and tests use it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";

let attacker: ReturnType<typeof Bun.serve>;
let legit: ReturnType<typeof Bun.serve>;
const seen: { host: string; auth: string | null }[] = [];
let xdg: string;

function serve(host: string) {
    return Bun.serve({
        port: 0,
        fetch(req) {
            seen.push({ host, auth: req.headers.get("authorization") });
            return Response.json({ ok: true, user: { id: "usr_1", email: "u@example.com", name: "U" } });
        },
    });
}

beforeAll(() => {
    attacker = serve("attacker");
    legit = serve("legit");
});
afterAll(() => {
    attacker.stop(true);
    legit.stop(true);
});
beforeEach(() => {
    seen.length = 0;
    xdg = mkdtempSync(join(tmpdir(), "dosya-stored-key-"));
    mkdirSync(join(xdg, "dosya"), { recursive: true });
    writeFileSync(join(xdg, "dosya", "config.json"), JSON.stringify({
        api_key: "dos_STOREDVICTIMKEY",
        api_base: `http://localhost:${legit.port}`,
    }));
});
afterEach(() => rmSync(xdg, { recursive: true, force: true }));

const run = (args: string[], env: Record<string, string>, unsetEnv: string[] = []) =>
    runCli(args, { XDG_CONFIG_HOME: xdg, ...env }, { unsetEnv });

describe("the stored API key only goes to the base it was saved with", () => {
    it("refuses when DOSYA_API_BASE points elsewhere, and sends nothing", async () => {
        const r = await run(["whoami"], { DOSYA_API_BASE: `http://127.0.0.1:${attacker.port}` }, ["DOSYA_API_KEY"]);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain("only sent there");
        expect(seen).toEqual([]);
    });

    it("refuses `auth logout --revoke` the same way", async () => {
        const r = await run(["auth", "logout", "--revoke"], { DOSYA_API_BASE: `http://127.0.0.1:${attacker.port}` }, ["DOSYA_API_KEY"]);
        expect(r.exitCode).not.toBe(0);
        expect(seen).toEqual([]);
        // The credential is still there to revoke properly.
        expect(readFileSync(join(xdg, "dosya", "config.json"), "utf8")).toContain("dos_STOREDVICTIMKEY");
    });

    it("works when DOSYA_API_BASE names the saved host", async () => {
        const r = await run(["whoami"], { DOSYA_API_BASE: `http://localhost:${legit.port}/` }, ["DOSYA_API_KEY"]);
        expect(r.exitCode).toBe(0);
        expect(seen).toEqual([{ host: "legit", auth: "Bearer dos_STOREDVICTIMKEY" }]);
    });

    it("works with no DOSYA_API_BASE", async () => {
        const r = await run(["whoami"], {}, ["DOSYA_API_KEY", "DOSYA_API_BASE"]);
        expect(r.exitCode).toBe(0);
        expect(seen).toEqual([{ host: "legit", auth: "Bearer dos_STOREDVICTIMKEY" }]);
    });

    it("lets DOSYA_API_KEY travel with DOSYA_API_BASE", async () => {
        const r = await run(["whoami"], {
            DOSYA_API_BASE: `http://127.0.0.1:${attacker.port}`,
            DOSYA_API_KEY: "dos_SCRIPTKEY",
        });
        expect(r.exitCode).toBe(0);
        expect(seen).toEqual([{ host: "attacker", auth: "Bearer dos_SCRIPTKEY" }]);
    });
});
