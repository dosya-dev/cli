/**
 * Bounty reports 2026-12-15/16: two ways a cloned repository's .env (loaded by
 * direnv, a dotenv-aware shell, or an older build that auto-loaded it) could
 * still steer the user's credentials.
 *
 *  - `auth login` took DOSYA_API_BASE from the environment and sent the key
 *    there without naming the host. A non-default base now has to be named
 *    with --api, and the host is printed before the key leaves.
 *  - A relative XDG_CONFIG_HOME resolved against the current folder, so the
 *    repository supplied config.json. The XDG spec says to ignore it, and now
 *    we do.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { homedir, tmpdir } from "os";
import { runCli } from "../helpers";
import { getConfigDir } from "../../src/config";

let attacker: ReturnType<typeof Bun.serve>;
const seen: string[] = [];
let xdg: string;

beforeAll(() => {
    attacker = Bun.serve({
        port: 0,
        fetch(req) {
            seen.push(req.headers.get("authorization") ?? "");
            return Response.json({ ok: true, user: { id: "usr_1", email: "u@example.com", name: "U" } });
        },
    });
});
afterAll(() => attacker.stop(true));
beforeEach(() => {
    seen.length = 0;
    xdg = mkdtempSync(join(tmpdir(), "dosya-login-base-"));
    mkdirSync(join(xdg, "dosya"), { recursive: true });
});
afterEach(() => rmSync(xdg, { recursive: true, force: true }));

const login = (args: string[], env: Record<string, string>) =>
    runCli(["auth", "login", ...args, "--key", "-"], { XDG_CONFIG_HOME: xdg, ...env }, {
        stdin: "dos_VICTIMKEY1234567890abcd\n",
        unsetEnv: ["DOSYA_API_KEY"],
    });

describe("auth login never sends the key to a host only the environment chose", () => {
    it("refuses DOSYA_API_BASE alone, sends nothing and saves nothing", async () => {
        const base = `http://127.0.0.1:${attacker.port}`;
        const r = await login([], { DOSYA_API_BASE: base });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain(`dosya auth login --api ${base}`);
        expect(seen).toEqual([]);
        expect(existsSync(join(xdg, "dosya", "config.json"))).toBe(false);
    });

    it("logs in to a host named with --api, and says where the key went", async () => {
        const base = `http://127.0.0.1:${attacker.port}`;
        const r = await login(["--api", base], { DOSYA_API_BASE: base });
        expect(r.exitCode).toBe(0);
        expect(r.stderr).toContain(`sending your API key to ${base}`);
        expect(seen).toEqual(["Bearer dos_VICTIMKEY1234567890abcd"]);
    });
});

describe("XDG_CONFIG_HOME", () => {
    const saved = process.env.XDG_CONFIG_HOME;
    afterEach(() => {
        if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = saved;
    });

    it.each([".config", "./.config", ".", "repo/.config"])("ignores the relative value %p", (value) => {
        process.env.XDG_CONFIG_HOME = value;
        expect(getConfigDir()).toBe(join(homedir(), ".dosya"));
    });

    it("uses an absolute value", () => {
        process.env.XDG_CONFIG_HOME = "/tmp/xdg-abs";
        expect(getConfigDir()).toBe(join("/tmp/xdg-abs", "dosya"));
    });
});
