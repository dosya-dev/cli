/**
 * `download -r` says that it is done only when everything is here, and
 * `verify` names what it could not see: locked folders, names that cannot be
 * saved, two files that are one name on this disk, a folder that is not there.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { DownloadLinks } from "../../src/sync/download-links";
import { probeCaseInsensitive } from "../../src/sync/config";

setDefaultTimeout(60_000);

const WS = "ws_whole";
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
let out: string;
const trashed = new Set<string>();
/** Downloads the storage refuses, by how often it still does. */
let refusals = 0;

beforeAll(() => {
    api = startFakeSyncApi({ hashes: true });
    api.install();
    server = serveFakeSyncApi(api, (path, method) => {
        if (path === "/api/folders/tree") {
            return Response.json({ ok: true, folders: [...api.folders.values()].map(f => ({ id: f.id, name: f.name, parent_id: f.parent_id, file_count: 0 })) });
        }
        const one = /^\/api\/folders\/([^/]+)$/.exec(path);
        if (one && method === "GET") {
            const f = api.folders.get(one[1]!);
            return f ? Response.json({ ok: true, folder: { id: f.id, name: f.name, workspace_id: WS, is_deleted: trashed.has(f.id) ? 1 : 0 } })
                : Response.json({ ok: false, error: "Folder not found" }, { status: 404 });
        }
        if (path.startsWith("/r2get/") && refusals > 0) { refusals--; return new Response("Request has expired", { status: 403 }); }
    });
});
afterAll(() => { server.stop(); api.stop(); });
beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-whole-")));
    out = join(base, "out");
    mkdirSync(join(base, "run"));
    for (const map of [api.files, api.folders, api.locked, trashed]) map.clear();
    refusals = 0;
    server.requests.length = 0;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const cli = (...args: string[]) => runCli(args,
    { XDG_CONFIG_HOME: join(base, "xdg"), HOME: base, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_whole", DOSYA_WORKSPACE: "" }, { cwd: join(base, "run") });
const get = async (target: string, ...more: string[]) => {
    const r = await cli("download", "-r", target, "-o", out, "--json", ...more);
    return { exit: r.exitCode, ...(r.stdout.trim() ? JSON.parse(r.stdout) : {}), text: r.stdout + r.stderr } as { exit: number; ok: boolean; downloaded?: number; total?: number; error?: string; failures: { file: string; error: string }[]; text: string };
};
const tree = (dir = ""): string[] => readdirSync(join(out, dir), { withFileTypes: true })
    .flatMap(e => { const path = dir ? `${dir}/${e.name}` : e.name; return e.isDirectory() ? tree(path) : [path]; }).sort();
const lock = (path: string) => api.locked.add(api.addRemoteFolderPath(path));

describe("download -r", () => {
    it("a plain tree is complete, with no request more than before", async () => {
        for (const path of ["a.txt", "x/b.txt", "x/y/c.txt"]) api.addRemoteFile(path, path);
        expect(await get(`${WS}:`)).toMatchObject({ exit: 0, ok: true, downloaded: 3, total: 3, failures: [] });
        expect(tree()).toEqual(["a.txt", "x/b.txt", "x/y/c.txt"]);
        expect(server.requests.filter(r => r.includes("/api/"))).toEqual(["GET /api/sync/snapshot", "POST /api/sync/download-manifest"]);
    });

    it("names a locked folder in it, by its path, and exits 1", async () => {
        api.addRemoteFile("a.txt", "a");
        api.addRemoteFile("Work/Secret/b.txt", "b");
        lock("Work/Secret");
        const r = await get(`${WS}:`);
        expect(r).toMatchObject({ exit: 1, ok: false, downloaded: 1, failures: [{ file: "Work/Secret/", error: expect.stringContaining("locked on dosya") }] });
        const text = await cli("download", "-r", `${WS}:`, "-o", out, "--force");
        expect(text.stderr).toContain("Failed: Work/Secret/: this folder is locked");
        expect(text.stdout).toContain("but not everything in this folder");
    });

    it("a locked target downloads nothing and says why", async () => {
        api.addRemoteFile("Secret/b.txt", "b");
        lock("Secret");
        const r = await get(`${WS}:Secret`);
        expect([r.exit, existsSync(out)]).toEqual([1, false]);
        expect(r.text).toContain("This folder is locked on dosya");
    });

    it("brings names with a letter and a colon in front, and reports one that cannot be saved", async () => {
        if (process.platform === "win32") return;
        for (const path of ["A: Contracts/a.txt", "A:B test.txt", "ok.txt", "bad\nname.txt"]) api.addRemoteFile(path, path);
        const r = await get(`${WS}:`);
        expect(r).toMatchObject({ exit: 1, downloaded: 3, total: 4, failures: [{ error: expect.stringContaining("cannot be saved safely") }] });
        expect(tree()).toEqual(["A: Contracts/a.txt", "A:B test.txt", "ok.txt"]);
    });

    it("two names that are one on this disk: the second never replaces the first, also with --force", async () => {
        api.addRemoteFile("Report.txt", "first");
        api.addRemoteFile("report.txt", "second");
        const r = await get(`${WS}:`, "--force");
        if (!probeCaseInsensitive(out)) { expect(r).toMatchObject({ exit: 0, downloaded: 2 }); return; }
        expect(r).toMatchObject({ exit: 1, downloaded: 1, total: 2, failures: [{ file: "report.txt", error: expect.stringContaining("same name as Report.txt") }] });
        expect(readFileSync(join(out, "Report.txt"), "utf8")).toBe("first");
        // What was here before is still replaced.
        api.files.delete(api.paths().get("report.txt")!);
        expect(await get(`${WS}:`, "--force")).toMatchObject({ exit: 0, downloaded: 1 });
    });

    it("a folder id: unknown and trashed ones fail, a known one needs no workspace", async () => {
        api.addRemoteFile("Docs/a.txt", "a");
        const id = api.addRemoteFolderPath("Docs");
        expect((await get("fld_nowhere0000000000000")).text).toContain("Folder not found");
        expect((await get("fld_nowhere0000000000000")).exit).not.toBe(0);
        expect(await get(id)).toMatchObject({ exit: 0, downloaded: 1 });
        trashed.add(id);
        const r = await get(id, "--force");
        expect([r.exit === 0, r.text.includes("in the trash")]).toEqual([false, true]);
    });

    it("a link that has expired is asked for again, once for each file", async () => {
        for (const path of ["a.txt", "b.txt"]) api.addRemoteFile(path, path);
        refusals = 1;
        expect(await get(`${WS}:`)).toMatchObject({ exit: 0, downloaded: 2 });
        refusals = 2; // the fresh link of the first file is refused as well: that is the answer
        expect(await get(`${WS}:`, "--force")).toMatchObject({ exit: 1, downloaded: 1, failures: [{ file: "a.txt", error: "HTTP 403" }] });
    });
});

it("links of a long run are renewed before they expire, for the files that still wait", async () => {
    let now = 0;
    const asked: string[][] = [];
    const file = api.addRemoteFile("a.txt", "a");
    const links = await DownloadLinks.sign({
        downloadUrls: async ids => { asked.push(ids); return ids.map(fileId => ({ fileId, url: `${server.url}/r2get/${file}?${asked.length}`, name: fileId, size: 1 })); },
    }, ["one", "two", "three"], () => now);
    const signal = new AbortController().signal;
    expect((await links.open("one", signal)).status).toBe(200);
    now = 13 * 60_000;
    await Promise.all([links.open("two", signal), links.open("three", signal)]);
    expect(asked).toEqual([["one", "two", "three"], ["two", "three"]]);
});

describe("verify", () => {
    const local = (files: Record<string, string>) => {
        for (const [path, text] of Object.entries(files)) { mkdirSync(join(out, path, ".."), { recursive: true }); writeFileSync(join(out, path), text); }
    };
    const verify = async (...more: string[]) => {
        const r = await cli("verify", out, `${WS}:`, "--json", "--hash-wait", "0", ...more);
        return { exit: r.exitCode, ...JSON.parse(r.stdout) };
    };

    it("a locked folder is not checked: named, and a failure with --strict", async () => {
        api.addRemoteFile("a.txt", "a");
        api.addRemoteFile("Secret/b.txt", "b");
        lock("Secret");
        local({ "a.txt": "a" });
        expect(await verify()).toMatchObject({ exit: 0, skipped: [{ path: "Secret", reason: "locked" }], missing: [] });
        expect(await verify("--strict")).toMatchObject({ exit: 6, skipped: [{ path: "Secret", reason: "locked" }] });
    });

    it("files here under it are not called missing, and the check does not pass", async () => {
        api.addRemoteFile("a.txt", "a");
        api.addRemoteFile("Secret/b.txt", "b");
        lock("Secret");
        local({ "a.txt": "a", "Secret/b.txt": "b", "gone.txt": "g" });
        expect(await verify()).toMatchObject({ exit: 6, missing: ["gone.txt"], skipped: [{ path: "Secret", reason: "locked" }] });
        rmSync(join(out, "gone.txt"));
        expect(await verify()).toMatchObject({ exit: 6, missing: [] });
    });

    it("a name with a letter and a colon in front is compared", async () => {
        if (process.platform === "win32") return;
        api.addRemoteFile("A:B test.txt", "x");
        local({ "A:B test.txt": "x" });
        expect(await verify("--strict")).toMatchObject({ exit: 0, missing: [] });
    });

    it("a folder id that is not there is no empty folder", async () => {
        local({ "a.txt": "a" });
        const r = await cli("verify", out, "fld_nowhere0000000000000");
        expect(r.stdout + r.stderr).toContain("Folder not found");
    });
});
