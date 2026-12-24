// Extra and empty arguments. A command reads as many arguments as it knows,
// and whatever was left on the line used to be dropped in silence: `trash
// empty <id>` emptied the whole trash, `share revoke a b` revoked only `a`.
// These run the real CLI against a local API that records every request.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let root: string;

beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "dosya-extra-args-"));
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            requests.push(`${req.method} ${url.pathname}${url.search}`);
            if (req.method === "GET" && url.pathname === "/api/files") {
                const trashed = url.searchParams.get("deleted") === "1";
                return Response.json({
                    ok: true,
                    folders: [],
                    files: trashed
                        ? ["a", "b", "c"].map(n => ({ id: `file_${n}`, name: `${n}.txt`, size_bytes: 1, deleted_at: 1 }))
                        : [{ id: "file_r", name: "report.pdf", size_bytes: 1, updated_at: 1, extension: "pdf" }],
                    pagination: { page: 1, total_pages: 1, total_files: 1 },
                });
            }
            if (url.pathname === "/api/folders/tree") {
                return Response.json({ ok: true, folders: [{ id: "fld_a", name: "archive", parent_id: null }] });
            }
            if (url.pathname === "/api/search") return Response.json({ ok: true, files: [], folders: [], shared: [] });
            return Response.json({ ok: true, permanent: false });
        },
    });
});
afterAll(() => {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { requests = []; });

/** Requests that change something on the server. */
const writes = () => requests.filter(r => !r.startsWith("GET "));

/** A config directory of its own, so a command that writes or deletes it is seen. */
let homes = 0;
function home(): { xdg: string; file: string } {
    const xdg = join(root, `home-${homes++}`);
    mkdirSync(join(xdg, "dosya"), { recursive: true });
    const file = join(xdg, "dosya", "config.json");
    writeFileSync(file, JSON.stringify({ api_key: "dos_stored", api_base: `http://localhost:${server.port}`, default_workspace: "ws_default" }), { mode: 0o600 });
    return { xdg, file };
}

function dosya(args: string[], xdg = home().xdg) {
    return runCli(args, { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test", XDG_CONFIG_HOME: xdg });
}

describe("an argument the command does not take", () => {
    it("trash empty <id> refuses and leaves the trash alone", async () => {
        const res = await dosya(["trash", "empty", "file_a", "--force"]);
        expect(writes()).toEqual([]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain('"file_a"');
        expect(res.stderr).toContain("Usage: dosya trash empty");
        expect(res.stdout).toBe("");
    });

    it("prints the --json failure object", async () => {
        const res = await dosya(["trash", "empty", "file_a", "--force", "--json"]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        const body = JSON.parse(res.stdout);
        expect(body.ok).toBe(false);
        expect(body.exit_code).toBe(2);
        expect(body.error).toContain('"file_a"');
    });

    it("share revoke a b revokes neither", async () => {
        const res = await dosya(["share", "revoke", "lnk_a", "lnk_b"]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain('"lnk_b"');
        expect(res.stderr).not.toContain('"lnk_a"');
    });

    it("uninstall something removes nothing", async () => {
        const { xdg, file } = home();
        const res = await dosya(["uninstall", "something", "--force"], xdg);
        expect(existsSync(file)).toBe(true);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain('"something"');
    });

    it("auth logout something keeps the stored key", async () => {
        const { xdg, file } = home();
        const res = await dosya(["auth", "logout", "everywhere"], xdg);
        expect(existsSync(file)).toBe(true);
        expect(res.exitCode).toBe(2);
    });

    it("the commands that take none say so before any request", async () => {
        const lines = [
            ["whoami"], ["usage"], ["df"], ["starred"], ["workspace", "list"], ["workspace", "create", "--name", "New"],
            ["member", "list"], ["member", "roles"], ["member", "invite", "--email", "a@b.com"], ["config", "path"],
            ["trash", "list"], ["share", "list"], ["sync", "list"], ["sync", "stop"], ["upgrade"],
        ];
        for (const line of lines) {
            const res = await dosya([...line, "extra"]);
            expect({ line, code: res.exitCode, stdout: res.stdout, named: res.stderr.includes('"extra"') })
                .toEqual({ line, code: 2, stdout: "", named: true });
        }
        expect(requests).toEqual([]);
    }, 30_000);

    it("upload, download and sync refuse what they would have left out", async () => {
        const a = join(root, "a.txt");
        const b = join(root, "b.txt");
        writeFileSync(a, "a");
        writeFileSync(b, "b");
        const up = await dosya(["upload", a, b]);
        expect(up.exitCode).toBe(2);
        expect(up.stderr).toContain("b.txt");
        const down = await dosya(["download", "file_a", "file_b", "-o", root]);
        expect(down.exitCode).toBe(2);
        expect(down.stderr).toContain("--zip");
        const run = await dosya(["sync", "run", "p1", "p2"]);
        expect(run.exitCode).toBe(2);
        expect(run.stderr).toContain('"p2"');
        expect(requests).toEqual([]);
    }, 20_000);

    it("a long path is shortened so that the file can still be told", async () => {
        const folder = join(root, "a folder with quite a long name", "and another one below it");
        const res = await dosya(["upload", join(folder, "first.txt"), join(folder, "second.txt")]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("second.txt");
        expect(res.stderr).toContain("...");
        expect(requests).toEqual([]);
    });

    it("a search of several words looks for all of them", async () => {
        const res = await dosya(["search", "annual", "report"]);
        expect(res.exitCode).toBe(0);
        expect(new URL(requests[0].slice(4), "http://x").searchParams.get("q")).toBe("annual report");
    });
});

describe("an empty argument (an unset variable in a script)", () => {
    it("rm deletes nothing instead of only the other target", async () => {
        const res = await dosya(["rm", "", "file_b", "--force"]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("argument 1 is empty");
    });

    it("mv does not turn into a rename", async () => {
        const res = await dosya(["mv", "", "report.pdf", "archive"]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("argument 1 is empty");
    });

    it("sync run does not run every pair, and trash empty does not run", async () => {
        for (const line of [["sync", "run", ""], ["sync", "", "run"], ["trash", "empty", "", "--force"], ["trash", "", "empty", "--force"]]) {
            const res = await dosya(line);
            expect({ line, code: res.exitCode, said: /argument 1 is empty/.test(res.stderr) }).toEqual({ line, code: 2, said: true });
        }
        expect(requests).toEqual([]);
    }, 20_000);

    it("names the empty one by its place, in --json too", async () => {
        const res = await dosya(["trash", "restore", "a.txt", "", "--json"]);
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.stdout).error).toContain("argument 2 is empty");
    });

    it("an empty --workspace does not send a deletion or an invitation to the default workspace", async () => {
        for (const line of [["trash", "empty", "--force", "-w", ""], ["trash", "empty", "-w", "--force"], ["rm", "report.pdf", "--workspace="], ["member", "invite", "--email", "a@b.com", "-w", ""]]) {
            const res = await dosya(line);
            expect({ line, code: res.exitCode, said: /--workspace is empty/.test(res.stderr) }).toEqual({ line, code: 2, said: true });
        }
        expect(requests).toEqual([]);
    }, 20_000);

    it("read-only commands still ignore it", async () => {
        const res = await dosya(["ls", ""]);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("report.pdf");
        expect(requests[0]).toContain("workspace_id=ws_default");
    });

    it("config set <key> \"\" still clears a setting", async () => {
        const { xdg, file } = home();
        const res = await dosya(["config", "set", "default_workspace", ""], xdg);
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(readFileSync(file, "utf8")).default_workspace).toBe("");
        const noKey = await dosya(["config", "set", "", "ws_x"], xdg);
        expect(noKey.exitCode).toBe(2);
        expect(noKey.stderr).toContain("argument 1 is empty");
    });
});

describe("--dry-run", () => {
    it("does not run a command that has none", async () => {
        for (const line of [["rm", "file_a", "--dry-run"], ["trash", "empty", "--force", "--dry-run"], ["mv", "file_a", "fld_a", "--dry-run"], ["share", "revoke", "lnk_a", "--dry-run"]]) {
            const res = await dosya(line);
            expect({ line, code: res.exitCode, said: /has no --dry-run/.test(res.stderr) }).toEqual({ line, code: 2, said: true });
        }
        expect(requests).toEqual([]);
    }, 20_000);
});

describe("--help", () => {
    it("explains every command, whatever else is on the line", async () => {
        const lines = [
            ["auth", "login"], ["auth", "logout"], ["whoami"], ["ls"], ["search"], ["info"], ["stat"], ["tree"], ["usage"], ["df"],
            ["upload"], ["download"], ["share"], ["share", "revoke"], ["rm"], ["mv"], ["cp"], ["mkdir"], ["star"], ["unstar"], ["starred"],
            ["trash", "empty"], ["versions"], ["sync", "run"], ["verify"], ["workspace", "delete"], ["member", "invite"],
            ["config", "set"], ["completion"], ["uninstall"], ["upgrade"],
        ];
        const { xdg, file } = home();
        for (const line of lines) {
            const res = await dosya([...line, "x", "", "y", "z", "--help"], xdg);
            expect({ line, code: res.exitCode, help: res.stdout.includes("Usage:") }).toEqual({ line, code: 0, help: true });
        }
        expect(requests).toEqual([]);
        expect(existsSync(file)).toBe(true);
    }, 60_000);
});
