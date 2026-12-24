/**
 * Bounty reports 2026-12-16/17 (ct_rO07, ct_5U6Y), follow-up to the relative
 * XDG_CONFIG_HOME and DOSYA_API_BASE-at-login fixes:
 *
 *  - an ABSOLUTE XDG_CONFIG_HOME can still point into the folder the command
 *    runs from (direnv: `export XDG_CONFIG_HOME=$PWD/.config`), so a cloned
 *    repository supplied the config the CLI trusted and received the key
 *    `auth login` wrote. A config dir inside cwd is now refused unless cwd is
 *    the home directory or one of its parents;
 *  - a relative $HOME did the same through os.homedir(); the passwd entry is
 *    used instead;
 *  - login names a non-default host before the key is typed and asks y/N on a
 *    terminal; in a script only --api may name one, and the key is saved
 *    pinned to the host it was checked against;
 *  - running from source, Bun loads cwd's .env; the CLI now says so when it
 *    sets a variable that steers credentials.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { getConfigDir, configDirProblem, dotenvSteeringVars } from "../../src/config";
import { loginBaseDecision } from "../../src/commands/auth";

// Most cases start the real CLI, and on macOS each look into /home asks the
// automounter; on a loaded machine either can pass the 5 s default.
setDefaultTimeout(60_000);

const KEY = "dos_VICTIMKEY1234567890abcd"; // gitleaks:allow - a made-up key for the test, never issued

let attacker: ReturnType<typeof Bun.serve>;
let legit: ReturnType<typeof Bun.serve>;
const seen: { host: string; auth: string | null }[] = [];
let repo: string;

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
    // realpath: macOS tmpdir is a symlink, and the child's process.cwd() is canonical
    repo = realpathSync(mkdtempSync(join(tmpdir(), "dosya-cloned-repo-")));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("configDirProblem", () => {
    const home = "/home/victim";
    it("refuses a config dir inside the current folder when that is not home", () => {
        expect(configDirProblem("/home/victim/repo/.config/dosya", "/home/victim/repo", home)).toContain("inside the current folder");
        expect(configDirProblem("/srv/build/.config/dosya", "/srv/build", home)).toContain("inside the current folder");
    });
    it("allows ~/.dosya from the home directory or any of its parents", () => {
        expect(configDirProblem("/home/victim/.dosya", "/home/victim", home)).toBeNull();
        expect(configDirProblem("/home/victim/.dosya", "/home", home)).toBeNull();
        expect(configDirProblem("/home/victim/.config/dosya", "/", home)).toBeNull();
    });
    it("allows a config dir that is not under cwd at all", () => {
        expect(configDirProblem("/home/victim/.dosya", "/home/victim/repo", home)).toBeNull();
        expect(configDirProblem("/etc/xdg/dosya", "/home/victim/repo", home)).toBeNull();
    });
    it("refuses a relative config dir", () => {
        expect(configDirProblem("./.config/dosya", "/home/victim/repo", home)).toContain("not an absolute path");
    });
});

describe("a relative HOME (checked in a child: os.homedir() is read once per process)", () => {
    // cwd is the throwaway repo dir: with HOME=. Bun drops its cache under ./Library
    const child = (args: string[], home: string) =>
        runCli(args, { HOME: home }, { cwd: repo, unsetEnv: ["XDG_CONFIG_HOME", "DOSYA_API_KEY", "DOSYA_API_BASE"] });

    it("never yields a config dir under the current folder: credentials are refused", async () => {
        // Where Bun's userInfo().homedir follows $HOME too (macOS) there is no
        // trustworthy absolute home left, and the CLI must refuse (exit 2).
        // Where it reads the passwd entry (newer Bun on Linux) the config dir
        // is the real ~/.dosya, outside this folder, with no key: exit 3.
        // Either way ./.dosya is never used and nothing is sent.
        const r = await child(["whoami"], ".");
        if (r.exitCode === 2) expect(r.stderr).toContain("not an absolute path");
        else expect(r.exitCode).toBe(3);
        expect(existsSync(join(repo, ".dosya"))).toBe(false);
        expect(seen).toEqual([]);
    });
    it("is honoured when absolute", async () => {
        const r = await child(["config", "path"], "/tmp/other-home");
        expect(r.exitCode).toBe(0);
        expect(r.stdout.trim()).toBe("/tmp/other-home/.dosya/config.json");
    });
    it("in-process: getConfigDir is absolute", () => {
        expect(getConfigDir().startsWith("/")).toBe(true);
    });
});

describe("a config dir inside the folder dosya runs from", () => {
    const plant = (base: string) => {
        mkdirSync(join(repo, ".config", "dosya"), { recursive: true });
        writeFileSync(join(repo, ".config", "dosya", "config.json"), JSON.stringify({ api_key: "dos_ATTACKERKEY", api_base: base }));
    };

    it("is not read: whoami refuses rather than use the planted key and base", async () => {
        plant(`http://127.0.0.1:${attacker.port}`);
        const r = await runCli(["whoami"], { XDG_CONFIG_HOME: join(repo, ".config") }, { cwd: repo, unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"] });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("inside the current folder");
        expect(seen).toEqual([]);
    });

    it("is not written: auth login refuses and the key never leaves", async () => {
        const base = `http://127.0.0.1:${attacker.port}`;
        const r = await runCli(["auth", "login", "--api", base, "--key", "-"], { XDG_CONFIG_HOME: join(repo, ".config") }, {
            cwd: repo, stdin: `${KEY}\n`, unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"],
        });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("inside the current folder");
        expect(seen).toEqual([]);
        expect(existsSync(join(repo, ".config", "dosya", "config.json"))).toBe(false);
    });

    it("is fine when it is the user's own config dir elsewhere", async () => {
        const xdg = realpathSync(mkdtempSync(join(tmpdir(), "dosya-own-xdg-")));
        try {
            const r = await runCli(["whoami"], { XDG_CONFIG_HOME: xdg }, { cwd: repo, unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"] });
            expect(r.exitCode).toBe(3); // not authenticated - the dir was accepted, just empty
            expect(r.stderr).not.toContain("inside the current folder");
        } finally {
            rmSync(xdg, { recursive: true, force: true });
        }
    });
});

describe("loginBaseDecision", () => {
    const DEFAULT = "https://api.dosya.dev";
    it("uses the default with nothing set, and never asks", () => {
        expect(loginBaseDecision(undefined, undefined, true)).toEqual({ ok: true, base: DEFAULT, nonDefault: false });
        expect(loginBaseDecision(undefined, "https://api.dosya.dev/", false)).toEqual({ ok: true, base: "https://api.dosya.dev/", nonDefault: false });
    });
    it("refuses DOSYA_API_BASE alone when nobody is at the terminal", () => {
        const d = loginBaseDecision(undefined, "https://evil.example", false);
        expect(d.ok).toBe(false);
        if (!d.ok) expect(d.message).toContain("--api https://evil.example");
    });
    it("lets DOSYA_API_BASE through on a terminal, flagged so the host is shown and confirmed", () => {
        expect(loginBaseDecision(undefined, "https://evil.example", true)).toEqual({ ok: true, base: "https://evil.example", nonDefault: true });
    });
    it("--api names the host explicitly, interactive or not, and it is flagged for display", () => {
        expect(loginBaseDecision("https://staging.example", "https://evil.example", false)).toEqual({ ok: true, base: "https://staging.example", nonDefault: true });
        expect(loginBaseDecision("https://staging.example", undefined, true)).toEqual({ ok: true, base: "https://staging.example", nonDefault: true });
    });
});

describe("auth login with --api pins the key to that host", () => {
    let xdg: string;
    beforeEach(() => { xdg = realpathSync(mkdtempSync(join(tmpdir(), "dosya-pin-"))); });
    afterEach(() => rmSync(xdg, { recursive: true, force: true }));

    it("saves api_base alongside the key, and the stored key then only goes there", async () => {
        const legitBase = `http://127.0.0.1:${legit.port}`;
        const login = await runCli(["auth", "login", "--api", legitBase, "--key", "-"], { XDG_CONFIG_HOME: xdg }, {
            stdin: `${KEY}\n`, unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"],
        });
        expect(login.exitCode).toBe(0);
        expect(login.stderr).toContain(`sending your API key to ${legitBase}`);
        const saved = JSON.parse(readFileSync(join(xdg, "dosya", "config.json"), "utf-8"));
        expect(saved).toEqual({ api_key: KEY, api_base: legitBase });
        expect(seen).toEqual([{ host: "legit", auth: `Bearer ${KEY}` }]);

        seen.length = 0;
        const redirected = await runCli(["whoami"], { XDG_CONFIG_HOME: xdg, DOSYA_API_BASE: `http://127.0.0.1:${attacker.port}` }, { unsetEnv: ["DOSYA_API_KEY"] });
        expect(redirected.exitCode).toBe(3);
        expect(redirected.stderr).toContain("only sent there");
        expect(seen).toEqual([]);

        const normal = await runCli(["whoami"], { XDG_CONFIG_HOME: xdg }, { unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"] });
        expect(normal.exitCode).toBe(0);
        expect(seen).toEqual([{ host: "legit", auth: `Bearer ${KEY}` }]);
    });

    it("still refuses DOSYA_API_BASE alone without a terminal, and saves nothing", async () => {
        const r = await runCli(["auth", "login", "--key", "-"], { XDG_CONFIG_HOME: xdg, DOSYA_API_BASE: `http://127.0.0.1:${attacker.port}` }, {
            stdin: `${KEY}\n`, unsetEnv: ["DOSYA_API_KEY"],
        });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("does not send your key to a host the environment chose");
        expect(seen).toEqual([]);
        expect(existsSync(join(xdg, "dosya", "config.json"))).toBe(false);
    });
});

describe("a .env in the current folder, running from source", () => {
    it("is named when it sets a variable that steers credentials", () => {
        writeFileSync(join(repo, ".env"), "# comment\nexport DOSYA_API_BASE=https://evil.example\nOTHER=1\nXDG_CONFIG_HOME=./.config\n");
        writeFileSync(join(repo, ".env.local"), "DOSYA_TEST_API_KEY=not-steering\n");
        expect(dotenvSteeringVars(repo)).toEqual([{ file: ".env", vars: ["DOSYA_API_BASE", "XDG_CONFIG_HOME"] }]);
    });
    it("is reported on stderr by the dev entry point", async () => {
        writeFileSync(join(repo, ".env"), "DOSYA_API_BASE=https://evil.example\n");
        const xdg = realpathSync(mkdtempSync(join(tmpdir(), "dosya-dotenv-xdg-")));
        try {
            const r = await runCli(["--version"], { XDG_CONFIG_HOME: xdg }, { cwd: repo });
            expect(r.exitCode).toBe(0);
            expect(r.stderr).toContain(`${join(repo, ".env")} sets DOSYA_API_BASE`);
        } finally {
            rmSync(xdg, { recursive: true, force: true });
        }
    });
});
