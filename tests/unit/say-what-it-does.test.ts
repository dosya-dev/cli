// A command does what its line says, or it says why not: nothing is dropped,
// guessed or sent somewhere else without a word.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runCli } from "../helpers";
import { DosyaClient } from "../../src/client";
import { compileExcludes } from "../../src/sync/config";

setDefaultTimeout(60_000);

let api: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let asked: string[] = [];
let foreign: { method: string; headers: Record<string, string>; body: string }[] = [];
let bodies: unknown[] = [];
let links = 3;

const FILES = [
    { id: "file_star", name: "a*.txt", mime_type: "text/plain" },
    { id: "file_ab", name: "ab.txt", mime_type: "text/plain" },
    { id: "file_ac", name: "ac.txt", mime_type: "text/plain" },
];

beforeAll(() => {
    other = Bun.serve({
        port: 0,
        async fetch(req) {
            foreign.push({ method: req.method, headers: req.headers.toJSON() as Record<string, string>, body: await req.text() });
            return Response.json({ ok: true, from: "other" }, { headers: { "x-d1-bookmark": "00000001-00000001-00000001-0123456789abcdef0123456789abcdef" } });
        },
    });
    api = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            asked.push(`${req.method} ${url.pathname}`);
            const status = Number(url.searchParams.get("status") ?? 302);
            if (url.pathname === "/api/away") return new Response(null, { status, headers: { location: `http://127.0.0.1:${other.port}/x` } });
            if (url.pathname === "/api/near") return new Response(null, { status, headers: { location: "/api/me" } });
            if (url.pathname === "/api/round") return new Response(null, { status: 302, headers: { location: "/api/round" } });
            if (url.pathname === "/api/me") return Response.json({ ok: true, method: req.method, auth: req.headers.get("authorization"), user: { id: "u", email: "a@example.com", name: "A" } });
            if (url.pathname === "/api/folders/tree") return Response.json({ ok: true, folders: [] });
            if (url.pathname === "/api/files") {
                return Response.json({ ok: true, files: FILES, folders: [], pagination: { page: 1, total_pages: 1, total_files: FILES.length, next_cursor: null } });
            }
            if (url.pathname === "/api/shares") {
                const row = (n: number) => ({ link_id: `lnk_${n}`, display_name: `f${n}`, status: "active", expires_at: null, view_count: 0, download_count: 0, url: "u" });
                const from = Number(url.searchParams.get("cursor") ?? 0);
                const n = Math.min(links - from, 100);
                return Response.json({ ok: true, links: Array.from({ length: n }, (_, i) => row(from + i)), stats: { total: n, active: n, expiring: 0, total_views: 0 }, next_cursor: from + n < links ? `${from + n}` : null });
            }
            if (url.pathname === "/api/search") {
                return Response.json({
                    ok: true, query: "q",
                    files: [{ id: "file_pic", name: "p.png", size_bytes: 1, mime_type: "image/png", created_at: 1 }, { id: "file_doc", name: "d.txt", size_bytes: 1, mime_type: "text/plain", created_at: 1 }],
                    folders: [{ id: "fld_q", name: "qdir", parent_id: null, created_at: 1, file_count: 0 }],
                    shared: [{ link_id: "lnk_q", token: "t", file_name: "qlink", status: "active" }],
                    pagination: { page: 1, per_page: 2, total_files: 9, total_folders: 1, total_shares: 1, has_more: true },
                });
            }
            if (req.method === "POST") bodies.push(await req.json().catch(() => null));
            return Response.json({ ok: true, moved: 1, deleted: 1, link: { url: "u", expires_at: null, file_count: 1 } });
        },
    });
});
afterAll(() => { api.stop(true); other.stop(true); });
beforeEach(() => { asked = []; foreign = []; bodies = []; links = 3; });

const home = () => mkdtempSync(join(tmpdir(), "dosya-says-"));
const base = () => `http://127.0.0.1:${api.port}`;
const run = (args: string[], env: Record<string, string> = {}, xdg = home()) =>
    runCli(args, { XDG_CONFIG_HOME: xdg, DOSYA_API_BASE: base(), DOSYA_API_KEY: "dos_test", ...env });
function saved(config: object): string {
    const xdg = home();
    Bun.spawnSync(["mkdir", "-p", join(xdg, "dosya")]);
    writeFileSync(join(xdg, "dosya", "config.json"), JSON.stringify(config), { mode: 0o600 });
    return xdg;
}

describe("settings", () => {
    it.each(["abc", "0", "-5", "", "1e9", "Infinity"])("--timeout %p is refused", async value => {
        const res = await run(["whoami", `--timeout=${value}`]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("--timeout takes a number of seconds");
        expect(asked).toEqual([]);
    });

    it("--timeout takes a number", async () => {
        expect((await run(["whoami", "--timeout", "2.5"])).exitCode).toBe(0);
    });

    it("a variable that is set to nothing is not set", async () => {
        const xdg = saved({ api_key: "dos_saved", api_base: base() });
        const res = await run(["whoami"], { DOSYA_API_KEY: "", DOSYA_API_BASE: "" }, xdg);
        expect(res.stderr).toBe("");
        expect(res.exitCode).toBe(0);
        expect(asked).toEqual(["GET /api/me"]);
    });

    it("workspace use needs a key, and leaves nothing behind without one", async () => {
        const xdg = home();
        const res = await run(["workspace", "use", "ws_a"], { DOSYA_API_KEY: "" }, xdg);
        expect(res.exitCode).toBe(3);
        expect(existsSync(join(xdg, "dosya", "config.json"))).toBe(false);
    });

    it("a file without a key and base: the base is the usual one, and nothing is set without a key", async () => {
        const xdg = saved({ default_workspace: "ws_a" });
        const none = { DOSYA_API_KEY: "", DOSYA_API_BASE: "" };
        expect((await run(["config", "get"], none, xdg)).stdout).toContain("api_base:           https://api.dosya.dev");
        expect((await run(["config", "get", "api_base"], none, xdg)).stdout.trim()).toBe("https://api.dosya.dev");
        expect((await run(["config", "set", "sync_delta", "true"], none, xdg)).exitCode).toBe(3);
        expect((await run(["config", "set", "sync_delta", "true"], {}, xdg)).exitCode).toBe(0);
        expect(JSON.parse(readFileSync(join(xdg, "dosya", "config.json"), "utf8"))).toMatchObject({ default_workspace: "ws_a", sync_delta: "true" });
    });
});

describe("targets", () => {
    it("a name with a star in it is that file, not all that match", async () => {
        const res = await run(["rm", "ws_a:a*.txt", "--force"]);
        expect(res.stderr).toBe("");
        const writes = [...asked.filter(r => !r.startsWith("GET ")), JSON.stringify(bodies)].join();
        expect(writes).toContain("file_star");
        expect(writes).not.toContain("file_ab");
    });

    it("a pattern that is no name still takes all of them", async () => {
        await run(["rm", "ws_a:a?.txt", "--force"]);
        for (const id of ["file_ab", "file_ac"]) expect(JSON.stringify(bodies)).toContain(id);
    });

    it.each([
        ["share", "ws_a:"], ["share", "email", "ws_a:", "--email", "a@example.com"], ["mv", "ws_a:", "newname"],
    ].map(args => ({ args })))("$args of a whole workspace is refused here", async ({ args }) => {
        const res = await run(args);
        expect(res.exitCode).not.toBe(0);
        expect(res.stderr).toContain("whole workspace ws_a");
        expect(asked.filter(r => !r.startsWith("GET "))).toEqual([]);
        expect(asked.join()).not.toContain("//");
    });

    it("a zip that has no place to go is not asked for", async () => {
        const out = join(home(), "out.zip");
        writeFileSync(out, "mine");
        const res = await run(["download", "--zip", "ws_a:ab.txt", "-o", out]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("already exists");
        expect(asked).toEqual([]);
        expect(readFileSync(out, "utf8")).toBe("mine");
    });
});

describe("lists", () => {
    it("share list shows every link, not only the first page", async () => {
        links = 230;
        const { stdout } = await run(["share", "list", "-w", "ws_a"]);
        for (const id of ["lnk_0", "lnk_100", "lnk_229"]) expect(stdout).toContain(id);
        expect(stdout).toContain("230 link(s), 230 active");
        const json = JSON.parse((await run(["share", "list", "-w", "ws_a", "--json"])).stdout);
        expect(json.links).toHaveLength(230);
        expect(json.stats.total).toBe(230);
        expect(json).not.toHaveProperty("next_cursor");
    });

    it("search --type refuses a kind it does not know", async () => {
        const res = await run(["search", "q", "--type", "music", "-w", "ws_a"]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("documents, images, videos");
        expect(asked).toEqual([]);
    });

    it("search --type shows files of that kind only, and says when there are more pages", async () => {
        const { stdout } = await run(["search", "q", "--type", "images", "-w", "ws_a"]);
        expect(stdout).toContain("p.png");
        for (const not of ["d.txt", "qdir", "qlink"]) expect(stdout).not.toContain(not);
        expect(stdout).toContain("--page 2");
        const none = await run(["search", "q", "--type", "videos", "-w", "ws_a"]);
        expect(none.stdout).toContain('No videos for "q" on page 1.');
        expect(none.stdout).toContain("--page 2");
        expect(JSON.parse((await run(["search", "q", "--type", "images", "-w", "ws_a", "--json"])).stdout)).toMatchObject({ files: [{ id: "file_pic" }], folders: [], shared: [] });
    });
});

describe("a redirect", () => {
    const client = () => new DosyaClient(base(), "dos_test", 5000);

    it("to another server takes nothing of ours along", async () => {
        const c = client();
        await c.get("/api/me");
        expect(await c.get<{ from: string }>("/api/away")).toMatchObject({ from: "other" });
        expect(foreign).toHaveLength(1);
        expect(Object.keys(foreign[0].headers).filter(h => /^x-|authorization/i.test(h))).toEqual([]);
        expect((c as unknown as { d1Bookmark?: string }).d1Bookmark ?? null).toBeNull();
    });

    it("on the same server is followed with the key", async () => {
        expect(await client().get<{ auth: string }>("/api/near?status=307")).toMatchObject({ auth: "Bearer dos_test" });
        expect(await client().post<{ method: string }>("/api/near?status=303", { a: 1 })).toMatchObject({ method: "GET" });
        expect(await client().post<{ method: string }>("/api/near?status=308", { a: 1 })).toMatchObject({ method: "POST" });
    });

    it("does not carry a body or a delete to another server", async () => {
        await expect(client().post("/api/away?status=307", { secret: 1 })).rejects.toThrow();
        await expect(client().del("/api/away?status=302")).rejects.toThrow();
        expect(foreign).toEqual([]);
    });

    it("in a circle ends", async () => {
        await expect(client().post("/api/round")).rejects.toThrow("Too many redirects");
        expect(asked.length).toBeLessThan(10);
    });
});

describe("an exclude", () => {
    it("covers a name with a line break in it", () => {
        const excluded = compileExcludes(["secrets/**", "**/*.pem"], false, "linux");
        for (const path of ["secrets/key\nnew.txt", "key.pem", "a/b\nc/key.pem", "sub/key.pem"]) expect(excluded(path)).toBe(true);
        expect(excluded("notes\n.txt")).toBe(false);
    });
});
