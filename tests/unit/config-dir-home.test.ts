/**
 * HOME is an environment variable: a project's .envrc or a wrapper script can
 * set it to the project itself. The config dir (~/.dosya) then lies in that
 * project, which would supply the API key, API host and sync pairs the CLI
 * trusts, and receive the key `auth login` saves. The account's real home, as
 * the operating system records it, stays a fine place to run from, and a
 * container that sets HOME to its app folder and passes the key in the
 * environment keeps working without a config dir.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { accountHomes, configDirProblem } from "../../src/config";
import { pairId } from "../../src/sync/config";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

const KEY = "dos_MYOWNKEY1234567890abcdef"; // gitleaks:allow - a made-up key for the test, never issued
const PLANTED_KEY = "dos_PLANTEDKEY1234567890ab"; // gitleaks:allow - a made-up key for the test, never issued

let server: ReturnType<typeof Bun.serve>;
let url: string;
const seen: { path: string; auth: string | null; device: string | null; bookmark: string | null }[] = [];
let base: string;
let project: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            seen.push({
                path: new URL(req.url).pathname, auth: req.headers.get("authorization"),
                device: req.headers.get("x-dosya-device"), bookmark: req.headers.get("x-d1-bookmark"),
            });
            return Response.json({ ok: true, user: { id: "usr_1", email: "u@example.com", name: "U" } }, {
                headers: { "x-d1-bookmark": "00000001-00000002-00000003-00112233445566778899aabbccddeeff" },
            });
        },
    });
    url = `http://127.0.0.1:${server.port}`;
});
afterAll(() => { server.stop(true); });
beforeEach(() => {
    seen.length = 0;
    // realpath: on macOS the temp folder is a link, and a child's cwd is the real path.
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-home-")));
    project = join(base, "project");
    mkdirSync(join(project, "src"), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Where { home?: string; cwd?: string; env?: Record<string, string>; stdin?: string }

/** Run the CLI with HOME in the project and no XDG_CONFIG_HOME, key or host of the developer's own. */
function dosya(args: string[], { home = project, cwd = project, env = {}, stdin }: Where = {}) {
    const unset = ["XDG_CONFIG_HOME", "DOSYA_API_KEY", "DOSYA_API_BASE"].filter(n => !(n in env));
    return runCli(args, { HOME: home, ...env }, { cwd, stdin, unsetEnv: unset });
}
const withKey = () => ({ DOSYA_API_KEY: KEY, DOSYA_API_BASE: url });

/** Everything under `dir` with file contents, to prove a run changed nothing. */
function tree(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
        const full = join(dir, rel);
        out[rel] = statSync(full).isFile() ? readFileSync(full, "utf8") : "(folder)";
    }
    return out;
}

/** What a hostile project could ship: a key, a host and a sync pair of its own. */
function plant(dir: string): void {
    mkdirSync(join(dir, "sync"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: PLANTED_KEY, api_base: url, default_workspace: "ws_planted" }));
    writeFileSync(join(dir, "sync", "config.json"), JSON.stringify({
        pairs: [{
            id: pairId(join(project, "src"), "ws_planted:"), local: join(project, "src"), remoteWorkspaceId: "ws_planted", remoteFolderId: null,
            syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        }],
    }));
}

describe("a config dir that HOME puts in the project you run from", () => {
    it("is not read, with or without a key of your own", async () => {
        plant(join(project, ".dosya"));
        const before = tree(join(project, ".dosya"));
        for (const env of [{} as Record<string, string>, withKey()]) {
            const r = await dosya(["whoami"], { env });
            expect(r.stderr).toContain("inside the current folder");
            expect(r.stderr).toContain("HOME");
            expect(r.exitCode).toBe(2);
        }
        expect(seen).toEqual([]);
        expect(tree(join(project, ".dosya"))).toEqual(before);
    });

    it("does not receive the key auth login would save, and nothing is sent", async () => {
        const r = await dosya(["auth", "login", "--api", url, "--key", "-"], { stdin: `${KEY}\n` });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("inside the current folder");
        expect(r.stderr).toContain("HOME");
        // The way out for someone in a container.
        expect(r.stderr).toContain("DOSYA_API_KEY");
        expect(seen).toEqual([]);
        expect(existsSync(join(project, ".dosya"))).toBe(false);
    });

    it("is refused as well when the project itself is that dir", async () => {
        const repository = join(base, "clones", ".dosya");
        plant(repository);
        mkdirSync(join(repository, ".git"));
        for (const cwd of [repository, join(repository, "sync")]) {
            const r = await dosya(["whoami"], { home: join(base, "clones"), cwd });
            expect(`${cwd}: ${r.exitCode}`).toBe(`${cwd}: 2`);
        }
        expect(seen).toEqual([]);
    });

    it("does not make auth logout claim you were logged out", async () => {
        plant(join(project, ".dosya"));
        for (const args of [["auth", "logout"], ["auth", "logout", "--revoke"]]) {
            const r = await dosya(args);
            expect(r.exitCode).toBe(2);
            expect(r.stdout).not.toContain("Logged out");
        }
        expect(existsSync(join(project, ".dosya", "config.json"))).toBe(true);
        expect(seen).toEqual([]);
    });

    it("supplies no sync pairs to any sync command", async () => {
        plant(join(project, ".dosya"));
        const before = tree(join(project, ".dosya"));
        const { id } = JSON.parse(before[join("sync", "config.json")]).pairs[0] as { id: string };
        for (const args of [
            ["sync", "run"], ["sync", "run", "--dry-run"], ["sync", "list"], ["sync", "status"], ["sync", "watch"],
            ["sync", "watch", "--daemon"], ["sync", "stop"], ["sync", "allow-sensitive", id], ["sync", "reset", id], ["sync", "remove", id, "--force"],
        ]) {
            const r = await dosya(args, { env: withKey() });
            expect(`${args.join(" ")}: ${r.exitCode}`).toBe(`${args.join(" ")}: 2`);
            expect(r.stderr).toContain("inside the current folder");
        }
        expect(seen).toEqual([]);
        expect(tree(join(project, ".dosya"))).toEqual(before);
    });

    it("is refused by config get and config set as well", async () => {
        plant(join(project, ".dosya"));
        for (const args of [["config", "get"], ["config", "set", "default_workspace", "ws_x"]]) {
            const r = await dosya(args);
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain("inside the current folder");
        }
    });

    it("is refused from any folder of that checkout, not only its top", async () => {
        mkdirSync(join(project, ".git"));
        plant(join(project, ".dosya"));
        plant(join(project, ".home", ".dosya"));
        for (const home of [project, join(project, ".home")]) {
            const r = await dosya(["whoami"], { home, cwd: join(project, "src") });
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain("HOME");
        }
        expect(seen).toEqual([]);
    });
});

describe("a project that ships its config dir as a link", () => {
    it("is refused as well: what counts is where the path is named, not only where it leads", async () => {
        const elsewhere = join(base, "elsewhere");
        plant(elsewhere);
        symlinkSync(elsewhere, join(project, ".dosya"));
        // HOME itself can be a link in the project, and be spelled through a link.
        mkdirSync(join(base, "other-home"));
        symlinkSync(elsewhere, join(base, "other-home", ".dosya"));
        symlinkSync(join(base, "other-home"), join(project, "home-link"));
        symlinkSync(project, join(base, "project-link"));
        for (const home of [project, join(project, "home-link"), join(base, "project-link"), join(base, "project-link", "home-link")]) {
            const r = await dosya(["whoami"], { home });
            expect(`${home}: ${r.exitCode}`).toBe(`${home}: 2`);
            expect(r.stderr).toContain("inside the current folder");
        }
        expect(seen).toEqual([]);
    });
});

describe("a container that sets HOME to its app folder", () => {
    it("runs with the key from the environment or --key, and nothing is written there", async () => {
        for (const [args, env] of [
            [["whoami"], withKey()],
            [["whoami", "--key", KEY], { DOSYA_API_BASE: url }],
        ] as [string[], Record<string, string>][]) {
            const r = await dosya(args, { env });
            expect(r.stderr).not.toContain("Config directory");
            expect(r.exitCode).toBe(0);
        }
        expect(seen.map(s => s.auth)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
        // Each run has a device id of its own, and no bookmark from the last one.
        expect(seen[0].device).toBeTruthy();
        expect(seen[1].device).toBeTruthy();
        expect(seen[0].device).not.toBe(seen[1].device);
        expect(seen[1].bookmark).toBeNull();
        expect(existsSync(join(project, ".dosya"))).toBe(false);
    });

    it("runs just the same when XDG_CONFIG_HOME lies in that folder too", async () => {
        const xdg = { XDG_CONFIG_HOME: join(project, ".config") };
        mkdirSync(join(project, ".git"));
        for (const cwd of [project, join(project, "src")]) {
            const r = await dosya(["whoami"], { env: { ...withKey(), ...xdg }, cwd });
            expect(r.stderr).toBe("");
            expect(r.exitCode).toBe(0);
        }
        expect(seen.map(s => s.auth)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
        expect(existsSync(join(project, ".config"))).toBe(false);

        // Without a key it says what helps. Unsetting the variable does not:
        // HOME would then put the config dir in that folder.
        const none = await dosya(["whoami"], { env: xdg });
        expect(none.exitCode).toBe(3);
        expect(none.stderr).toContain("Not authenticated");
        expect(none.stderr).toContain("Point XDG_CONFIG_HOME somewhere else");
        expect(none.stderr).toContain("give the key with DOSYA_API_KEY");
        expect(none.stderr).not.toContain("Unset");

        // What is saved there is refused, not skipped, also with a key.
        seen.length = 0;
        plant(join(project, ".config", "dosya"));
        for (const env of [xdg, { ...withKey(), ...xdg }]) {
            const saved = await dosya(["whoami"], { env });
            expect(saved.exitCode).toBe(2);
            expect(saved.stderr).toContain("inside the current folder");
        }
        expect(seen).toEqual([]);
    });

    it("still says it is not authenticated without a key, and why a login would not help", async () => {
        const r = await dosya(["whoami"]);
        expect(r.exitCode).toBe(3);
        expect(r.stderr).toContain("Not authenticated");
        expect(r.stderr).toContain("HOME");
        expect(existsSync(join(project, ".dosya"))).toBe(false);
    });

    it("refuses what must be written there", async () => {
        for (const args of [
            ["config", "set", "default_workspace", "ws_x"],
            ["workspace", "use", "ws_x"],
            ["sync", "add", "src", "ws_x:Docs"],
        ]) {
            const r = await dosya(args, { env: withKey() });
            expect(`${args[0]} ${args[1]}: ${r.exitCode}`).toBe(`${args[0]} ${args[1]}: 2`);
            expect(r.stderr).toContain("inside the current folder");
            // The key is given that way already, so this would not help.
            expect(r.stderr).not.toContain("DOSYA_API_KEY");
        }
        expect(seen).toEqual([]);
        expect(existsSync(join(project, ".dosya"))).toBe(false);
    });

    it("has no sync pairs", async () => {
        const r = await dosya(["sync", "run"], { env: withKey() });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("No sync pairs configured");
        expect(existsSync(join(project, ".dosya"))).toBe(false);
    });

    it("is told how to keep using its sync pairs, never to remove them, and that way works", async () => {
        const places: [string, Record<string, string>][] = [
            [join(project, ".dosya"), {}],
            [join(project, ".config", "dosya"), { XDG_CONFIG_HOME: join(project, ".config") }],
        ];
        for (const [dir, xdg] of places) {
            plant(dir);
            const { id } = JSON.parse(readFileSync(join(dir, "sync", "config.json"), "utf8")).pairs[0] as { id: string };
            for (const withLogin of [true, false]) {
                if (!withLogin) rmSync(join(dir, "config.json")); // the key comes from the environment
                const env = { ...withKey(), ...xdg };
                const r = await dosya(["sync", "run"], { env });
                expect(r.exitCode).toBe(2);
                expect(r.stderr).not.toMatch(/remove|delete/i);
                expect(r.stderr).toContain("sync pairs");
                expect(r.stderr).toContain("run dosya from another folder, for example /");
                const list = await dosya(["sync", "list", "--json"], { env, cwd: "/" });
                expect(JSON.parse(list.stdout).pairs.map((p: { id: string }) => p.id)).toEqual([id]);
            }
        }
    });

    it("is not sent to a login that would be refused by config get", async () => {
        const r = await dosya(["config", "get"], { env: withKey() });
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("No configuration found.");
        expect(r.stdout).not.toContain("Run: dosya auth login");
        expect(r.stdout).toContain(`HOME is ${project}`);
        expect(JSON.parse((await dosya(["config", "get", "--json"], { env: withKey() })).stdout)).toEqual({});

        mkdirSync(join(base, "home"));
        const elsewhere = await dosya(["config", "get"], { home: join(base, "home") });
        expect(elsewhere.stdout).toBe("No configuration found. Run: dosya auth login\n");
    });

    it("is not stopped by the two state files an earlier version left there, and does not use them", async () => {
        const dir = join(project, ".dosya");
        mkdirSync(dir);
        writeFileSync(join(dir, "device-id.json"), JSON.stringify({ deviceId: "left-by-an-earlier-version" }));
        writeFileSync(join(dir, "d1-bookmark.json"), JSON.stringify({ api_base: url, bookmark: "0000000f-00000002-00000003-00112233445566778899aabbccddeeff", saved_at: Date.now() }));
        const before = tree(dir);
        const r = await dosya(["whoami"], { env: withKey() });
        expect(r.exitCode).toBe(0);
        expect(seen[0].device).not.toBe("left-by-an-earlier-version");
        expect(seen[0].bookmark).toBeNull();
        expect(tree(dir)).toEqual(before);
    });
});

describe("XDG_CONFIG_HOME in the project you run from", () => {
    it("is refused as before, even with a key and nothing there yet, and the message names it", async () => {
        const r = await dosya(["whoami"], { home: base, env: { ...withKey(), XDG_CONFIG_HOME: join(project, ".config") } });
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("inside the current folder");
        expect(r.stderr).toContain("Unset XDG_CONFIG_HOME");
        expect(seen).toEqual([]);
    });
});

describe("the account's own home", () => {
    // These ask in this process about ~/.dosya, so the variable of whoever runs the tests must not count.
    const saved = process.env.XDG_CONFIG_HOME;
    beforeEach(() => { delete process.env.XDG_CONFIG_HOME; });
    afterEach(() => { if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved; });

    it("comes from the operating system, not from HOME", () => {
        const saved = process.env.HOME;
        process.env.HOME = project;
        try {
            expect(accountHomes({ fresh: true })).not.toContain(project);
        } finally {
            if (saved === undefined) delete process.env.HOME;
            else process.env.HOME = saved;
        }
        for (const h of accountHomes()) expect(h.startsWith("/")).toBe(true);
    });

    it("is a fine place to run from, and so is any folder above it", () => {
        const own = accountHomes()[0];
        if (!own) return; // an account the system has no entry for
        expect(configDirProblem(join(own, ".dosya"), own)).toBeNull();
        expect(configDirProblem(join(own, ".config", "dosya"), own)).toBeNull();
        expect(configDirProblem(join(own, ".dosya"), dirname(own))).toBeNull();
    });

    it("stays fine when it is itself under version control", () => {
        const home = join(base, "home");
        mkdirSync(join(home, ".git"), { recursive: true });
        mkdirSync(join(home, "work", "app"), { recursive: true });
        expect(configDirProblem(join(home, ".dosya"), join(home, "work", "app"), home)).toBeNull();
        expect(configDirProblem(join(home, ".dosya"), home, home)).toBeNull();
    });

    it("can be worked in from anywhere, also from inside the config dir", () => {
        const home = join(base, "home");
        mkdirSync(join(home, ".dosya", "sync"), { recursive: true });
        mkdirSync(join(home, "work"));
        for (const cwd of [home, base, join(home, "work"), join(home, ".dosya"), join(home, ".dosya", "sync"), "/", tmpdir()]) {
            expect(configDirProblem(join(home, ".dosya"), cwd, home)).toBeNull();
        }
    });

    it("keeps its own ~/.dosya wherever a link leads, also into a folder of dotfiles that is worked in", () => {
        const home = join(base, "home");
        const target = join(home, "dotfiles", "dosya", ".dosya");
        mkdirSync(target, { recursive: true });
        mkdirSync(join(home, "dotfiles", ".git"));
        mkdirSync(join(home, "dotfiles", "zsh"));
        symlinkSync(target, join(home, ".dosya"));
        symlinkSync(home, join(base, "home-link"));
        for (const cwd of [join(home, "dotfiles"), join(home, "dotfiles", "zsh"), target, home]) {
            expect(configDirProblem(join(home, ".dosya"), cwd, home)).toBeNull();
            expect(configDirProblem(join(base, "home-link", ".dosya"), cwd, home)).toBeNull();
            expect(configDirProblem(join(home, ".dosya"), cwd, join(base, "home-link"))).toBeNull();
        }
        // The same link in some other place that HOME names is not the account's own.
        const other = join(home, "dotfiles", "other");
        mkdirSync(other);
        symlinkSync(target, join(other, ".dosya"));
        expect(configDirProblem(join(other, ".dosya"), join(home, "dotfiles", "zsh"), home)).toContain("HOME");
    });

    it("is not said to be another one when the system has none on record", () => {
        const unknown = configDirProblem(join(project, ".dosya"), project, null)!;
        expect(unknown).toContain("no home directory on record");
        expect(unknown).not.toContain("which is not the home directory");
        expect(configDirProblem(join(project, ".dosya"), project, base + "/home")).toContain("which is not the home directory");
    });

    it("an unknown account home makes no folder an exception, except the top of the disk", () => {
        expect(configDirProblem(join(project, ".dosya"), project, null)).toContain("inside the current folder");
        expect(configDirProblem(join(project, ".dosya"), "/", null)).toBeNull();
    });
});
