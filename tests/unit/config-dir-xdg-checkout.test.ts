/**
 * A project's .envrc can point XDG_CONFIG_HOME into the project, and it applies
 * in every folder below it. The config that comes with a checkout is refused in
 * all of them, not only at the top. Somebody's own ~/.config is a different
 * matter: people keep it in git, or linked into a folder of dotfiles, and work
 * in there.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { configDirProblem } from "../../src/config";
import { pairId } from "../../src/sync/config";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

const KEY = "dos_MYOWNKEY1234567890abcdef"; // gitleaks:allow - a made-up key for the test, never issued
const PLANTED_KEY = "dos_PLANTEDKEY1234567890ab"; // gitleaks:allow - a made-up key for the test, never issued

let server: ReturnType<typeof Bun.serve>;
let url: string;
const seen: (string | null)[] = [];
let base: string;
let project: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            seen.push(req.headers.get("authorization"));
            return Response.json({ ok: true, user: { id: "usr_1", email: "u@example.com", name: "U" } });
        },
    });
    url = `http://127.0.0.1:${server.port}`;
});
afterAll(() => { server.stop(true); });
beforeEach(() => {
    seen.length = 0;
    // realpath: on macOS the temp folder is a link, and a child's cwd is the real path.
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-xdg-")));
    project = join(base, "project");
    mkdirSync(join(project, "src", "deep"), { recursive: true });
    mkdirSync(join(base, "home"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** Run the CLI with XDG_CONFIG_HOME in the project and HOME elsewhere. */
function dosya(args: string[], cwd: string, opts: { env?: Record<string, string>; stdin?: string } = {}) {
    const env = opts.env ?? {};
    return runCli(args, { HOME: join(base, "home"), XDG_CONFIG_HOME: join(project, ".config"), ...env }, {
        cwd, stdin: opts.stdin, unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"].filter(n => !(n in env)),
    });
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
function plant(dir: string): string {
    const id = pairId(join(project, "src"), "ws_planted:");
    mkdirSync(join(dir, "sync"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: PLANTED_KEY, api_base: url, default_workspace: "ws_planted" }));
    writeFileSync(join(dir, "sync", "config.json"), JSON.stringify({
        pairs: [{
            id, local: join(project, "src"), remoteWorkspaceId: "ws_planted", remoteFolderId: null,
            syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        }],
    }));
    return id;
}

describe("a config dir that XDG_CONFIG_HOME puts in a checkout", () => {
    const config = () => join(project, ".config", "dosya");

    it("is not read in any folder of that checkout, with or without a key of your own", async () => {
        mkdirSync(join(project, ".git"));
        plant(config());
        const before = tree(config());
        for (const cwd of [project, join(project, "src"), join(project, "src", "deep"), join(project, ".config"), config()]) {
            for (const env of [{}, withKey()]) {
                const r = await dosya(["whoami"], cwd, { env });
                expect(`${cwd}: ${r.exitCode}`).toBe(`${cwd}: 2`);
                expect(r.stderr).toContain("Unset XDG_CONFIG_HOME");
                expect(r.stderr).toContain(project);
            }
        }
        expect(seen).toEqual([]);
        expect(tree(config())).toEqual(before);
    });

    it("does not receive the key auth login would save, and nothing is sent", async () => {
        mkdirSync(join(project, ".git"));
        const login = () => dosya(["auth", "login", "--api", url, "--key", "-"], join(project, "src"), { stdin: `${KEY}\n` });
        const empty = await login();
        expect(empty.exitCode).toBe(2);
        expect(empty.stderr).toContain("Unset XDG_CONFIG_HOME");
        expect(existsSync(join(project, ".config"))).toBe(false);

        plant(config());
        const before = tree(config());
        expect((await login()).exitCode).toBe(2);
        expect(tree(config())).toEqual(before);
        expect(seen).toEqual([]);
    });

    it("supplies no sync pairs, and is neither changed nor cleared from there", async () => {
        mkdirSync(join(project, ".git"));
        const id = plant(config());
        const before = tree(config());
        for (const args of [
            ["sync", "run"], ["sync", "list"], ["sync", "watch"], ["sync", "watch", "--daemon"], ["sync", "stop"], ["sync", "reset", id],
            ["config", "get"], ["config", "set", "default_workspace", "ws_x"], ["auth", "logout"], ["uninstall", "--force"],
        ]) {
            const r = await dosya(args, join(project, "src"), { env: withKey() });
            expect(`${args.join(" ")}: ${r.exitCode}`).toBe(`${args.join(" ")}: 2`);
            expect(r.stderr).toContain("Unset XDG_CONFIG_HOME");
        }
        expect(seen).toEqual([]);
        expect(tree(config())).toEqual(before);
    });

    it("is known by a .git file as well, as in a worktree or submodule, and by the .envrc alone", async () => {
        plant(config());
        for (const marker of [".git", ".envrc"]) {
            writeFileSync(join(project, marker), "");
            const r = await dosya(["whoami"], join(project, "src"));
            expect(`${marker}: ${r.exitCode}`).toBe(`${marker}: 2`);
            rmSync(join(project, marker));
        }
        expect(seen).toEqual([]);
    });

    it("is refused when the project ships it as a link: what counts is also where the path is named", async () => {
        mkdirSync(join(project, ".git"));
        const elsewhere = join(base, "elsewhere");
        plant(join(elsewhere, "dosya"));
        symlinkSync(elsewhere, join(project, ".config"));
        for (const cwd of [project, join(project, "src")]) {
            const r = await dosya(["whoami"], cwd);
            expect(`${cwd}: ${r.exitCode}`).toBe(`${cwd}: 2`);
        }
        expect(seen).toEqual([]);
    });

    it("is refused when the checkout itself is that dir: its name is not ours to trust", async () => {
        const repository = join(base, "clones", "dosya");
        mkdirSync(join(repository, ".git"), { recursive: true });
        mkdirSync(join(repository, "src"));
        plant(repository);
        const before = tree(repository);
        const env = { XDG_CONFIG_HOME: join(base, "clones") };
        for (const cwd of [repository, join(repository, "src")]) {
            const r = await dosya(["whoami"], cwd, { env });
            expect(`${cwd}: ${r.exitCode}`).toBe(`${cwd}: 2`);
            expect(r.stderr).toContain(`Config directory ${repository} is ${cwd === repository ? "the current folder" : repository}`);
            expect((await dosya(["auth", "login", "--api", url, "--key", "-"], cwd, { env, stdin: `${KEY}\n` })).exitCode).toBe(2);
        }
        expect(seen).toEqual([]);
        expect(tree(repository)).toEqual(before);
    });

    it("stops nobody whose key comes from outside while nothing is saved there", async () => {
        mkdirSync(join(project, ".git"));
        const r = await dosya(["whoami"], join(project, "src"), { env: withKey() });
        expect(r.stderr).toBe("");
        expect(r.exitCode).toBe(0);
        expect(seen).toEqual([`Bearer ${KEY}`]);
        expect(existsSync(join(project, ".config"))).toBe(false);

        const none = await dosya(["whoami"], join(project, "src"));
        expect(none.exitCode).toBe(3);
        expect(none.stderr).toContain("Unset XDG_CONFIG_HOME");
    });

    it("is fine for a run from outside that checkout", async () => {
        mkdirSync(join(project, ".git"));
        plant(config());
        const other = join(base, "other");
        mkdirSync(join(other, ".git"), { recursive: true });
        for (const cwd of [other, "/"]) expect((await dosya(["whoami"], cwd)).exitCode).toBe(0);
        expect(seen).toEqual([`Bearer ${PLANTED_KEY}`, `Bearer ${PLANTED_KEY}`]);
    });
});

describe("somebody's own ~/.config", () => {
    const saved = process.env.XDG_CONFIG_HOME;
    afterEach(() => {
        if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = saved;
    });
    /** What the CLI says about $XDG_CONFIG_HOME/dosya in `cwd`, for an account with `home` on record. */
    function problem(xdg: string, cwd: string, home: string | null = join(base, "home")): string | null {
        process.env.XDG_CONFIG_HOME = xdg;
        return configDirProblem(join(xdg, "dosya"), cwd, home);
    }
    const make = (...folders: string[]) => folders.forEach(f => mkdirSync(join(base, "home", f), { recursive: true }));

    it("may be under version control, and worked in", () => {
        make(".config/.git", ".config/nvim/lua", ".config/dosya/sync");
        const xdg = join(base, "home", ".config");
        for (const cwd of [".config", ".config/nvim", ".config/nvim/lua", ".config/dosya", ".config/dosya/sync", ".", "work"]) {
            expect(problem(xdg, join(base, "home", cwd))).toBeNull();
        }
    });

    it("may be a link into a folder of dotfiles that is worked in, however the variable spells it", () => {
        make("dotfiles/.git", "dotfiles/config/nvim", "dotfiles/zsh");
        symlinkSync(join(base, "home", "dotfiles", "config"), join(base, "home", ".config"));
        for (const xdg of [".config", "dotfiles/config"]) {
            for (const cwd of ["dotfiles", "dotfiles/zsh", "dotfiles/config", "dotfiles/config/nvim", "."]) {
                expect(problem(join(base, "home", xdg), join(base, "home", cwd))).toBeNull();
            }
        }
    });

    it("may hold dosya's folder as such a link", () => {
        make("dotfiles/.git", "dotfiles/dosya/.config/dosya", "dotfiles/zsh", ".config");
        symlinkSync(join(base, "home", "dotfiles", "dosya", ".config", "dosya"), join(base, "home", ".config", "dosya"));
        const xdg = join(base, "home", ".config");
        for (const cwd of ["dotfiles", "dotfiles/zsh", "dotfiles/dosya", "dotfiles/dosya/.config/dosya", ".config"]) {
            expect(problem(xdg, join(base, "home", cwd))).toBeNull();
        }
    });

    it("is fine in a home that is itself under version control, reached by any of its names", () => {
        make(".git", ".config", "work/app/.git", "work/app/src");
        symlinkSync(join(base, "home"), join(base, "home-link"));
        for (const home of [join(base, "home"), join(base, "home-link")]) {
            for (const via of [join(base, "home"), join(base, "home-link")]) {
                for (const cwd of [".", "work/app", "work/app/src", ".config"]) {
                    expect(problem(join(via, ".config"), join(base, "home", cwd), home)).toBeNull();
                }
            }
        }
    });

    it("is not claimed by a project that names its own folder .config", () => {
        make(".config");
        mkdirSync(join(project, ".git"));
        for (const cwd of [project, join(project, "src")]) {
            expect(problem(join(project, ".config"), cwd)).toContain("Unset XDG_CONFIG_HOME");
            expect(problem(join(project, ".config"), cwd, null)).toContain("Unset XDG_CONFIG_HOME");
        }
    });
});
