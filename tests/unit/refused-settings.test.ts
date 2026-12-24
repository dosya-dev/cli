/**
 * A settings file that cannot be read is not a missing one, and a value that
 * is empty or unknown is not a wish for the default.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { pairId } from "../../src/sync/config";

setDefaultTimeout(60_000);

let base: string;
let dir: string;
let requests: string[];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        fetch(req) {
            const { pathname } = new URL(req.url);
            requests.push(`${req.method} ${pathname}`);
            if (pathname === "/api/me") return Response.json({ ok: true, user: { id: "usr_1", email: "a@example.com", name: "A" } });
            if (pathname === "/api/folders/fld_x") return Response.json({ ok: true, folder: { id: "fld_x", workspace_id: "ws_other" } });
            return Response.json({ ok: false, error: "refused by the test" }, { status: pathname === "/api/roles" ? 401 : 404 });
        },
    });
});
afterAll(() => { server.stop(true); });
beforeEach(() => {
    requests = [];
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-refused-")));
    dir = join(base, "xdg", "dosya");
    mkdirSync(join(dir, "sync"), { recursive: true });
    mkdirSync(join(base, "run"));
    mkdirSync(join(base, "docs"));
    writeFileSync(join(base, "run", "a.txt"), "a");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const KEY = `dos_${"k".repeat(32)}`;
const config = () => join(dir, "config.json");
const save = (text: string | Buffer) => writeFileSync(config(), text, { mode: 0o600 });
const settings = () => JSON.stringify({ api_key: KEY, api_base: `http://127.0.0.1:${server.port}`, default_workspace: "ws_mine", sync_parallel: "3" });
const cli = (args: string[], env: Record<string, string> = {}, stdin?: string) => runCli(args, {
    XDG_CONFIG_HOME: join(base, "xdg"), HOME: base, DOSYA_API_BASE: `http://127.0.0.1:${server.port}`, ...env,
}, { cwd: join(base, "run"), stdin, unsetEnv: env.DOSYA_API_KEY ? [] : ["DOSYA_API_KEY"] });

describe("a damaged settings file", () => {
    const damaged = () => settings().replace("}", ",}");

    it("is named, never called missing, and its key is not printed", async () => {
        save(damaged());
        for (const args of [["config", "get"], ["config", "set", "sync_parallel", "4"], ["ls", "ws_mine"], ["whoami"]]) {
            const r = await cli(args);
            expect({ args, code: r.exitCode }).toEqual({ args, code: 3 });
            expect(r.stderr).toContain(`Cannot read your settings from ${config()}`);
            expect(r.stdout + r.stderr).not.toContain("No configuration found");
            expect(r.stdout + r.stderr).not.toContain("kkkk");
        }
        expect(readFileSync(config(), "utf8")).toBe(damaged());
        expect(requests).toEqual([]);
    });

    it("is kept by a login, and goes with a logout", async () => {
        save(damaged());
        const r = await cli(["auth", "login", "--key", "-", "--api", `http://127.0.0.1:${server.port}`], {}, "dos_new\n");
        expect(r.exitCode).toBe(0);
        const kept = readdirSync(dir).filter(n => n.startsWith("config.json.corrupt-"));
        expect(kept.length).toBe(1);
        expect(readFileSync(join(dir, kept[0]), "utf8")).toBe(damaged());
        expect(r.stderr).toContain(kept[0]);
        expect(JSON.parse(readFileSync(config(), "utf8")).api_key).toBe("dos_new");
        await cli(["auth", "logout"]);
        expect(readdirSync(dir).filter(n => n.startsWith("config.json"))).toEqual([]);
    });

    it("is not taken for a revoked key", async () => {
        save(damaged());
        const r = await cli(["auth", "logout", "--revoke"]);
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("was not revoked and may still work");
        expect(r.stdout + r.stderr).not.toContain("nothing to revoke");
        expect(existsSync(config())).toBe(true);
    });

    it("does not stop a command that was given a key, which says so", async () => {
        save(damaged());
        const r = await cli(["whoami"], { DOSYA_API_KEY: "dos_env" });
        expect(r.exitCode).toBe(0);
        expect(r.stderr).toContain("Cannot read your settings");
    });

    it("is read in every encoding an editor saves, and an empty or missing one is a first start", async () => {
        const text = settings();
        const le = Buffer.from(`\ufeff${text}`, "utf16le");
        for (const bytes of [Buffer.from(`\ufeff${text}`), le, Buffer.from(le).swap16()]) {
            save(bytes);
            expect((await cli(["config", "get", "default_workspace"])).stdout.trim()).toBe("ws_mine");
        }
        save("");
        expect((await cli(["config", "get"])).stdout).toContain("No configuration found");
        rmSync(config());
        expect((await cli(["config", "get"])).stdout).toContain("No configuration found");
    });
});

describe("a pair with a setting nobody knows", () => {
    for (const [field, value] of [["syncMode", "push_safe"], ["syncMode", undefined], ["conflictStrategy", "newest"]] as const) {
        it(`${field} ${value}: is named, and nothing is synced`, async () => {
            save(settings());
            const id = pairId(join(base, "docs"), "ws_mine:");
            const list = JSON.stringify({ pairs: [{
                id, local: join(base, "docs"), remoteWorkspaceId: "ws_mine", remoteFolderId: null, syncMode: "push-safe",
                conflictStrategy: "keep-both", excludes: [], pollIntervalMs: 15000, [field]: value,
            }] });
            writeFileSync(join(dir, "sync", "config.json"), list);
            const r = await cli(["sync", "run"]);
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain(`Sync pair ${id}`);
            expect(r.stderr).toContain(value ?? "push-safe");
            expect(requests).toEqual([]);
            expect(readFileSync(join(dir, "sync", "config.json"), "utf8")).toBe(list);
        });
    }
});

describe("an empty value", () => {
    beforeEach(() => save(settings()));

    const lines: [string, string[]][] = [
        ...["--mode", "--conflict", "--exclude"].map((f): [string, string[]] => [f, ["sync", "add", "../docs", "ws_mine:", f, ""]]),
        ["--exclude", ["sync", "add", "../docs", "ws_mine:", "--exclude", "", "--exclude", "*.tmp"]],
        ["--workspace", ["sync", "add", "../docs", "Docs", "-w", ""]],
        ["--workspace", ["upload", "a.txt", "-w", ""]],
        ["--workspace", ["download", "a.txt", "-w", ""]],
        ["--workspace", ["mv", "a.txt", "b", "-w", ""]],
        ["--workspace", ["cp", "a.txt", "b", "-w", ""]],
        ["--workspace", ["mkdir", "b", "-w", ""]],
        ["--workspace", ["star", "a.txt", "-w", ""]],
        ["--workspace", ["trash", "restore", "a.txt", "-w", ""]],
        ["--key", ["ls", "ws_mine", "--key", ""]],
        ["--key", ["sync", "add", "../docs", "ws_mine:", "--key", ""]],
    ];
    for (const [flag, line] of lines) {
        it(`${flag} is refused: ${line.map(a => a || '""').join(" ")}`, async () => {
            const r = await cli(line);
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain(flag);
            expect(requests).toEqual([]);
            expect(existsSync(join(dir, "sync", "config.json"))).toBe(false);
        });
    }
});

describe("sync add with the id of a folder in another workspace", () => {
    beforeEach(() => save(settings()));

    it("saves the workspace the folder is in", async () => {
        const r = await cli(["sync", "add", "../docs", "fld_x", "--mode", "pull"]);
        expect(r.exitCode).toBe(0);
        const [pair] = JSON.parse(readFileSync(join(dir, "sync", "config.json"), "utf8")).pairs;
        expect(pair).toMatchObject({ remoteWorkspaceId: "ws_other", remoteFolderId: "fld_x" });
        expect(pair.id).toBe(pairId(join(base, "docs"), "ws_other:fld_x"));
    });

    it("is refused when -w names a different one", async () => {
        const r = await cli(["sync", "add", "../docs", "fld_x", "-w", "ws_mine"]);
        expect(r.exitCode).toBe(2);
        expect(r.stderr).toContain("is in workspace ws_other, not in ws_mine");
        expect(existsSync(join(dir, "sync", "config.json"))).toBe(false);
    });
});

it("a refused key gets the advice that fits", async () => {
    save(settings());
    expect((await cli(["member", "roles"])).stderr).toContain("Run: dosya auth login");
    // Nothing can be saved in a config folder inside the current one, so a login is no way out.
    const r = await cli(["member", "roles", "-w", "ws_mine"], { XDG_CONFIG_HOME: join(base, "run"), HOME: join(base, "run"), DOSYA_API_KEY: "dos_env" });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain("Authentication failed");
    expect(r.stderr).not.toContain("Run: dosya auth login");
});
