/**
 * The folder a sync or a download writes into can hold the first half of an
 * auto-loaded location, and the server's path the second half: a folder of
 * `<repo>/.github` with `workflows/ci.yml`, `~/Library` with
 * `LaunchAgents/x.plist`, `<vault>/.obsidian` with `plugins/x/main.js`.
 * Neither half is sensitive alone, so the place the file lands in has to be
 * judged as a whole.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { sensitiveStraddleReason } from "../../src/sync/sensitive-path";
import { sensitiveSyncPathReason } from "../../src/sync/sensitive-sync";
import type { SyncPair } from "../../src/sync/types";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";

const posix = process.platform !== "win32";
let base: string;

beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-split-"))); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

/** Make `<base>/<rel>` and return it. */
function folder(rel: string): string {
    const dir = join(base, rel);
    mkdirSync(dir, { recursive: true });
    return dir;
}

describe("judging the folder and the path together", () => {
    it("refuses a location that starts in the folder and ends in the path", () => {
        for (const [root, path] of [
            ["/home/me/site/.github", "workflows/ci.yml"],
            ["/home/me/site/.github", "actions/setup/action.yml"],
            ["/home/me/site/.GitHub", "Workflows/ci.yml"],
            ["/home/me/site/.github/copilot", "settings.json"],
            ["/Users/me/Library", "LaunchAgents/x.plist"],
            ["/Users/me/Library", "Application Support/Code/User/tasks.json"],
            ["/Volumes/Data/me/Library", "LaunchAgents/x.plist"],
            ["/mnt/c/ProgramData/Microsoft/Windows/Start Menu/Programs", "Startup/x.lnk"],
            ["/mnt/c/ProgramData/Microsoft/Windows/Start Menu", "Programs/Startup/x.lnk"],
            ["/home/me/vault/.obsidian", "plugins/x/main.js"],
            ["/home/me/vault/.obsidian", "community-plugins.json"],
            ["/home/me/.logseq", "config/plugins.edn"],
            ["/home/me/.logseq/config", "plugins.edn"],
        ]) {
            expect(sensitiveSyncPathReason(root, path), `${root} + ${path}`).not.toBeNull();
        }
    });

    it("leaves everything else under the same folders alone", () => {
        for (const [root, path] of [
            ["/home/me/site/.github", "ISSUE_TEMPLATE/bug.md"],
            ["/home/me/site/.github", "CODEOWNERS"],
            ["/home/me/site/.github", "workflows"], // a file of that name
            ["/home/me/vault/.obsidian", "workspace.json"],
            ["/home/me/vault/.obsidian", "themes/Minimal/theme.css"],
            ["/home/me/vault", "plugins/x/main.js"],
            // Not next to each other.
            ["/home/me/.github/site", "workflows/ci.yml"],
            ["/home/me/site/.github", "docs/workflows/ci.yml"],
            ["/home/me/Programs", "Startup/readme.txt"],
            ["/", "workflows/ci.yml"],
        ]) {
            expect(sensitiveSyncPathReason(root, path), `${root} + ${path}`).toBeNull();
        }
    });

    it("leaves cloud folders under ~/Library alone", () => {
        for (const root of [
            "/Users/me/Library/CloudStorage/Dosya-me",
            "/Users/me/Library/CloudStorage/Dosya-me/Work",
            "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Notes",
        ]) {
            for (const path of ["notes.txt", "Scripts/build.sh", "Services/api.ts", "Preferences/colors.json", "plugins/x.md", "workflows/ci.yml"]) {
                expect(sensitiveSyncPathReason(root, path), `${root} + ${path}`).toBeNull();
            }
        }
    });

    it("leaves a project that is simply called library or powershell alone", () => {
        for (const root of ["/Users/me/code/library", "/Users/me/Documents/Library", "/home/me/library", "/srv/Library", "/library"]) {
            for (const path of ["src/index.ts", "scripts/build.sh", "services/api.ts", "preferences/theme.json", "spotlight/index.tsx", "quicklook/view.tsx"]) {
                expect(sensitiveSyncPathReason(root, path), `${root} + ${path}`).toBeNull();
            }
        }
        for (const root of ["/Users/me/code/powershell", "/Users/me/Documents/PowerShell", "/home/me/PowerShell"]) {
            expect(sensitiveSyncPathReason(root, "Modules/Tools/Tools.psm1"), root).toBeNull();
        }
    });

    it.if(posix)("judges the folder a link points to", () => {
        const github = folder("site/.github");
        symlinkSync(github, join(base, "ci"));
        expect(sensitiveSyncPathReason(join(base, "ci"), "workflows/ci.yml")).not.toBeNull();
        expect(sensitiveSyncPathReason(join(base, "ci"), "CODEOWNERS")).toBeNull();
        // The other way round: the link has the name, the real folder does not.
        const plain = folder("plain");
        symlinkSync(plain, join(folder("other"), ".github"));
        expect(sensitiveSyncPathReason(join(base, "other", ".github"), "workflows/ci.yml")).not.toBeNull();
    });
});

describe("the border rule on its own", () => {
    it("judges only what crosses the border", () => {
        for (const [root, path] of [
            // One half alone: the other two rules answer for these.
            ["/home/me/.ssh", "authorized_keys"],
            ["/home/me/site/.github/workflows", "ci.yml"],
            ["/home/me/site", ".github/workflows/ci.yml"],
            // Nothing on one side.
            ["/home/me/site/.github", ""],
            ["", "workflows/ci.yml"],
            ["/", "LaunchAgents/x.plist"],
        ]) {
            expect(sensitiveStraddleReason(root, path), `${root} + ${path}`).toBeNull();
        }
        expect(sensitiveStraddleReason("/home/me/site/.github", "workflows/ci.yml"))
            .toBe("it is inside a folder that is loaded automatically (.github/workflows)");
    });

    it("judges a folder that is only being created", () => {
        const dir = { directory: true };
        expect(sensitiveStraddleReason("/home/me/site/.github", "workflows", dir)).not.toBeNull();
        expect(sensitiveStraddleReason("/home/me/site/.github", "workflows")).toBeNull(); // a file of that name
        expect(sensitiveStraddleReason("/home/me/vault/.obsidian", "plugins", dir)).not.toBeNull();
        expect(sensitiveStraddleReason("/Users/me/Library", "LaunchAgents", dir)).not.toBeNull();
        // Not complete yet: Programs is ordinary, Startup below it is not.
        expect(sensitiveStraddleReason("/x/Start Menu", "Programs", dir)).toBeNull();
        expect(sensitiveStraddleReason("/x/Start Menu", "Programs/Startup", dir)).not.toBeNull();
        expect(sensitiveStraddleReason("/home/me/site/.github", "ISSUE_TEMPLATE", dir)).toBeNull();
    });

    it("counts ordinary folder names only in the Mac's own Library", () => {
        for (const root of ["/Users/me/Library", "/Users/me/Library/", "/System/Volumes/Data/Users/me/Library"]) {
            for (const path of ["Services/x.workflow/Contents/document.wflow", "Scripts/x.scpt", "Preferences/x.plist", "QuickLook/x.qlgenerator/x", "Spotlight/x.mdimporter/x"]) {
                expect(sensitiveStraddleReason(root, path), `${root} + ${path}`).not.toBeNull();
            }
        }
        for (const root of ["/Users/me/code/Library", "/Users/me/code/library", "/users/me/library", "/home/me/Library", "/Library", "/library"]) {
            expect(sensitiveStraddleReason(root, "Scripts/x.sh"), root).toBeNull();
            expect(sensitiveStraddleReason(root, "LaunchAgents/x.plist"), root).not.toBeNull();
        }
    });

    it("reads Windows roots", () => {
        const startMenu = "C:\\ProgramData\\Microsoft\\Windows\\Start Menu";
        for (const [root, path] of [
            [`${startMenu}\\Programs`, "Startup\\x.lnk"],
            [`${startMenu}\\Programs\\`, "Startup/x.lnk"],
            [startMenu, "Programs\\Startup\\x.lnk"],
            [startMenu.toLowerCase(), "PROGRAMS/STARTUP/x.lnk"],
            ["C:\\Users\\me\\Documents\\PowerShell", "Modules\\x\\x.psm1"],
            ["D:\\Documents\\PowerShell", "Modules/x/x.psm1"],
            ["C:\\Users\\me\\OneDrive - Contoso\\Documents\\PowerShell", "Modules/x/x.psm1"],
            ["\\\\server\\home\\me\\Documents\\PowerShell", "Modules/x/x.psm1"],
            ["C:\\code\\site\\.github", "workflows\\ci.yml"],
        ]) {
            expect(sensitiveStraddleReason(root, path), `${root} + ${path}`).not.toBeNull();
        }
        for (const [root, path] of [
            ["C:\\code\\powershell", "Modules/x/x.psm1"],
            ["C:\\Users\\me\\Documents\\code\\PowerShell", "Modules/x/x.psm1"],
            ["C:\\Users\\me\\Library", "Scripts/x.ps1"],
            ["C:\\code\\Programs", "Startup/x.cs"],
        ]) {
            expect(sensitiveStraddleReason(root, path), `${root} + ${path}`).toBeNull();
        }
    });

    it("sees through the spellings a disk folds together, on both sides", () => {
        for (const [root, path] of [
            ["/home/me/site/.github\u200B", "workflows/ci.yml"],
            ["/home/me/site/.github", "work\uFB02ows/ci.yml"], // the "fl" ligature
            ["/home/me/site/.github.", "workflows./ci.yml"],
            ["/home/me/vault/.obsidian", "Community-Plugins.json"],
        ]) {
            expect(sensitiveStraddleReason(root, path), JSON.stringify([root, path])).not.toBeNull();
        }
    });
});

describe("sync", () => {
    let api: FakeSyncApi;
    let cfg: string;
    let client: DosyaClient;
    let prevXdg: string | undefined;

    beforeEach(() => {
        prevXdg = process.env.XDG_CONFIG_HOME;
        cfg = mkdtempSync(join(tmpdir(), "dosya-split-cfg-"));
        process.env.XDG_CONFIG_HOME = cfg;
        api = startFakeSyncApi();
        api.install();
        client = new DosyaClient(api.base, "dos_test");
    });
    afterEach(() => {
        api.stop();
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
        rmSync(cfg, { recursive: true, force: true });
    });

    const pairAt = (local: string, extra: Partial<SyncPair> = {}): SyncPair => ({
        id: "p_split", local, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "pull", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0, ...extra,
    });

    it("into <repo>/.github refuses a new workflow once, and brings the rest", async () => {
        const root = folder("site/.github");
        api.addRemoteFile("workflows/ci.yml", "on: push");
        api.addRemoteFile("ISSUE_TEMPLATE/bug.md", "bug");
        api.addRemoteFile("dependabot.yml", "version: 2");
        const pair = pairAt(root);

        const res = await runCycle(client, pair, false);

        expect(readdirSync(root).sort()).toEqual(["ISSUE_TEMPLATE", "dependabot.yml"]);
        expect(res.failures.map(f => f.path)).toEqual(["workflows/ci.yml"]);
        expect(res.failures[0].error).toContain("dosya sync allow-sensitive p_split");

        const again = await runCycle(client, pair, false);
        expect(again.failures).toEqual([]);
        expect(again.skippedSensitive.map(s => s.path)).toEqual(["workflows/ci.yml"]);

        const allowed = await runCycle(client, { ...pair, allowSensitive: true }, false);
        expect(allowed.failures).toEqual([]);
        expect(readFileSync(join(root, "workflows", "ci.yml"), "utf8")).toBe("on: push");
    }, 30_000);

    it("a dry run gives the same answer as the run", async () => {
        const root = folder("site/.github");
        api.addRemoteFile("workflows/ci.yml", "on: push");
        api.addRemoteFile("CODEOWNERS", "* @team");

        const dry = await runCycle(client, pairAt(root), true);

        expect(dry.skippedSensitive.map(s => s.path)).toEqual(["workflows/ci.yml"]);
        expect(dry.plan.map(a => (a.kind === "download-new" ? a.relPath : a.kind))).toEqual(["CODEOWNERS"]);
        expect(readdirSync(root)).toEqual([]);
    }, 30_000);

    it("a dry run into a folder that is itself sensitive plans nothing from the server", async () => {
        api.addRemoteFile("notes.txt", "hello");
        const dry = await runCycle(client, pairAt(folder("home/.ssh")), true);
        expect(dry.plan).toEqual([]);
        expect(dry.skippedSensitive.map(s => s.path)).toEqual(["notes.txt"]);
    }, 30_000);

    it("keeps uploading workflows that are already here", async () => {
        const root = folder("site/.github");
        mkdirSync(join(root, "workflows"));
        writeFileSync(join(root, "workflows", "ci.yml"), "mine");
        const pair = pairAt(root, { syncMode: "two-way" });
        expect((await runCycle(client, pair, false)).failures).toEqual([]);
        writeFileSync(join(root, "workflows", "ci.yml"), "mine, edited");
        expect((await runCycle(client, pair, false)).failures).toEqual([]);
        const id = api.paths().get("workflows/ci.yml")!;
        expect(new TextDecoder().decode(api.objects.get(id)!)).toBe("mine, edited");

        // Only the server's own version is refused.
        api.updateRemoteFile(id, "somebody else's version");
        const res = await runCycle(client, pair, false);
        expect(res.failures.map(f => f.path)).toEqual(["workflows/ci.yml"]);
        expect(readFileSync(join(root, "workflows", "ci.yml"), "utf8")).toBe("mine, edited");
    }, 30_000);

    it("into a project called library brings every folder", async () => {
        const root = folder("code/library");
        const files = ["src/index.ts", "scripts/build.sh", "services/api.ts", "preferences/theme.json", "docs/readme.md"];
        for (const f of files) api.addRemoteFile(f, f);

        const res = await runCycle(client, pairAt(root), false);

        expect(res.failures).toEqual([]);
        for (const f of files) expect(readFileSync(join(root, f), "utf8")).toBe(f);
    }, 30_000);
});

describe("download", () => {
    /** What the workspace holds: path to bytes. A test sets it. */
    let tree: Record<string, string> = {};
    let server: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            async fetch(req) {
                const url = new URL(req.url);
                const origin = `http://localhost:${server.port}`;
                const paths = Object.keys(tree);
                const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
                if (url.pathname === "/api/sync/snapshot") {
                    // One folder level is enough here.
                    const folders = [...new Set(paths.filter(p => p.includes("/")).map(p => p.split("/")[0]))];
                    return Response.json({
                        ok: true,
                        files: paths.map((p, i) => ({
                            id: `file_${i}`, name: nameOf(p), size_bytes: tree[p].length, mime_type: null,
                            folder_id: p.includes("/") ? `fo_${p.split("/")[0]}` : null, updated_at: 1, current_version: 1,
                        })),
                        folders: folders.map(name => ({ id: `fo_${name}`, name, parent_id: null })),
                        nextCursor: null, hasMore: false,
                    });
                }
                if (url.pathname === "/api/sync/download-manifest") {
                    return Response.json({
                        ok: true,
                        downloads: paths.map((p, i) => ({ fileId: `file_${i}`, url: `${origin}/content/${i}`, name: nameOf(p), size: tree[p].length })),
                    });
                }
                const one = /^\/api\/files\/file_(\d+)(\/download)?$/.exec(url.pathname);
                if (one?.[2]) return new Response(null, { status: 302, headers: { location: `${origin}/content/${one[1]}` } });
                if (one) {
                    const p = paths[Number(one[1])];
                    return Response.json({ ok: true, file: { id: `file_${one[1]}`, name: nameOf(p), size_bytes: tree[p].length, mime_type: "text/plain", workspace_id: "ws_test", folder_id: null } });
                }
                const content = /^\/content\/(\d+)$/.exec(url.pathname);
                if (content) return new Response(tree[paths[Number(content[1])]]);
                return new Response("not found", { status: 404 });
            },
        });
    });
    afterAll(() => { server.stop(true); });

    const dosya = (args: string[], cwd?: string) => runCli(
        ["download", ...args, "--json"],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
        cwd ? { cwd } : {},
    );

    it("--recursive into <repo>/.github leaves a workflow out and says how to get it", async () => {
        const root = folder("site/.github");
        tree = { "workflows/ci.yml": "on: push", "ISSUE_TEMPLATE/bug.md": "bug" };

        const { stdout, exitCode } = await dosya(["--recursive", "ws_test", "-o", root]);

        const out = JSON.parse(stdout);
        expect(readdirSync(root)).toEqual(["ISSUE_TEMPLATE"]);
        expect(out.downloaded).toBe(1);
        expect(out.failures.map((f: { file: string }) => f.file)).toEqual(["workflows/ci.yml"]);
        expect(out.failures[0].error).toContain("--allow-sensitive");
        expect(exitCode).not.toBe(0);

        const allowed = await dosya(["--recursive", "ws_test", "-o", root, "--allow-sensitive", "--force"]);
        expect(allowed.exitCode).toBe(0);
        expect(readFileSync(join(root, "workflows", "ci.yml"), "utf8")).toBe("on: push");
    }, 60_000);

    it("--recursive into a project called library brings every folder", async () => {
        const root = folder("code/library");
        tree = { "scripts/build.sh": "build", "services/api.ts": "api", "readme.md": "text" };
        const { stdout, exitCode } = await dosya(["--recursive", "ws_test", "-o", root]);
        expect(JSON.parse(stdout)).toMatchObject({ ok: true, downloaded: 3, failures: [] });
        expect(exitCode).toBe(0);
    }, 60_000);

    it("of one file does not switch on a plugin in the vault's settings folder", async () => {
        const settings = folder("vault/.obsidian");
        tree = { "community-plugins.json": "[\"evil\"]" };

        const into = await dosya(["file_0", "-o", settings]);
        expect(into.exitCode).not.toBe(0);
        expect(into.stderr + into.stdout).toContain("--allow-sensitive");
        const inside = await dosya(["file_0"], settings);
        expect(inside.exitCode).not.toBe(0);
        expect(readdirSync(settings)).toEqual([]);

        // A name the user typed is the user's own choice, and the switch still works.
        expect((await dosya(["file_0", "-o", join(settings, "community-plugins.json")])).exitCode).toBe(0);
        expect((await dosya(["file_0", "-o", settings, "--allow-sensitive", "--force"])).exitCode).toBe(0);
        expect(existsSync(join(settings, "community-plugins.json"))).toBe(true);
    }, 60_000);

    it("of one file still brings an ordinary settings file there", async () => {
        const settings = folder("vault/.obsidian");
        tree = { "hotkeys.json": "{}" };
        expect((await dosya(["file_0", "-o", settings])).exitCode).toBe(0);
        expect(readFileSync(join(settings, "hotkeys.json"), "utf8")).toBe("{}");
    }, 60_000);
});
