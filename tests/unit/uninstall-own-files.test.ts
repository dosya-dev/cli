/**
 * `dosya uninstall` removes what the CLI wrote and nothing else. Its config
 * dir is only a name: with XDG_CONFIG_HOME=~/Projects it is ~/Projects/dosya,
 * which may be somebody's source folder, and it may be, or hold, a link to a
 * folder that matters.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { pairId } from "../../src/sync/config";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

let base: string;
let dir: string;

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-uninst-")));
    dir = join(base, "xdg", "dosya");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const cli = (...args: string[]) => runCli(args, { XDG_CONFIG_HOME: join(base, "xdg") }, { unsetEnv: ["DOSYA_API_KEY", "DOSYA_API_BASE"] });
const uninstall = (...flags: string[]) => cli("uninstall", "--force", ...flags);
/** The files that stayed, as the output names them. */
const named = (stdout: string) => /only removes files it knows are its own: (.*)/.exec(stdout)?.[1].split(", ") ?? [];

function put(root: string, files: Record<string, string | Buffer>): void {
    for (const [rel, text] of Object.entries(files)) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        writeFileSync(join(root, rel), text);
    }
}
function tree(root: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rel of readdirSync(root, { recursive: true }) as string[]) {
        out[rel] = statSync(join(root, rel)).isFile() ? readFileSync(join(root, rel), "utf8") : "(folder)";
    }
    return out;
}

const ID = pairId("/a", "ws_1:");
/** Every file a CLI of any version leaves in its config dir. */
const OWN: Record<string, string> = {
    "config.json": JSON.stringify({ api_key: "dos_x", api_base: "https://api.dosya.dev", default_workspace: "ws_1", sync_delta: "true" }),
    "config.json.tmp": JSON.stringify({ api_key: "dos_x", api_base: "https://api.dosya.dev" }),
    "config.json.4711.tmp": "{\"api_key\": \"do",
    "config.json.4711123456789.tmp": "",
    "device-id.json": JSON.stringify({ deviceId: "x" }),
    "device-id.json.4711.tmp": "",
    "d1-bookmark.json": "{}",
    "d1-bookmark.json.lock": "",
    "d1-bookmark.json.47110001.tmp": "",
    "sync/config.json": JSON.stringify({ pairs: [{ id: ID, local: "/a", remoteWorkspaceId: "ws_1", remoteFolderId: null }] }),
    "sync/config.json.4711.tmp": "",
    "sync/watch.pid": "{}",
    "sync/watch.log": "Watching",
    "sync/watch.4710.ready": "4711",
    [`sync/state/${ID}.json`]: "{}",
    [`sync/state/${ID}.json.4711.tmp`]: "",
    [`sync/state/${ID}.json.corrupt-1760000000000`]: "garbage",
    [`sync/state/${ID}.damaged`]: "/x",
};

describe("dosya uninstall", () => {
    it("removes everything the CLI wrote, and the folder with it", async () => {
        put(dir, OWN);
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(existsSync(dir)).toBe(false);
        expect(existsSync(join(base, "xdg"))).toBe(true);
        expect(r.stdout).toContain(`Removed ${dir}`);
    });

    it("does nothing to a folder that only shares the name", async () => {
        put(dir, {
            "config.json": JSON.stringify({ name: "my project", api_base: "https://example.com" }),
            "README.md": "# dosya, the source",
            "src/main.ts": "export {};",
            "sync/config.json": JSON.stringify({ pairs: ["EUR/TRY"] }),
            "sync/watch.log": "a log of ours",
            "sync/state/notes.json": "{}",
            ".git/HEAD": "ref: refs/heads/main",
        });
        const before = tree(dir);
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(tree(dir)).toEqual(before);
        expect(r.stdout).toContain("README.md");
        expect(r.stdout).toContain("src");
    });

    it("takes its own files out of a folder that also holds someone else's, and names what stays", async () => {
        const theirs = {
            "README.md": "# source", "src/main.ts": "export {};", "sync/notes.txt": "mine", "sync/state/mine.json": "{}",
            // On Linux the desktop app's data folder can be this very folder.
            "sync/sync-config.json": JSON.stringify({ pairs: [] }), "sync/index.db": "db", "sync/device-id.json": "{}",
        };
        put(dir, { ...OWN, ...theirs });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        const left = tree(dir);
        expect(Object.keys(left).filter(k => left[k] !== "(folder)").sort()).toEqual(Object.keys(theirs).sort());
        for (const name of ["README.md", "src", "sync"]) expect(r.stdout).toContain(name);
    });

    it("leaves a config dir that is a link, and what it leads to", async () => {
        const target = join(base, "dotfiles", "dosya");
        put(target, { ...OWN, "keep.txt": "keep" });
        const before = tree(target);
        mkdirSync(join(base, "xdg"));
        symlinkSync(target, dir);
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(tree(target)).toEqual(before);
        expect(lstatSync(dir).isSymbolicLink()).toBe(true);
        // The key is still there, so say where.
        expect(r.stdout).toContain(target);
        expect(r.stdout).not.toContain("dosya config removed");
        expect(r.stderr).toContain("API key is still stored");
    });

    it("never follows a link inside it", async () => {
        const target = join(base, "documents");
        put(target, OWN);
        const before = tree(target);
        put(dir, { "device-id.json": "{}" });
        symlinkSync(join(target, "sync"), join(dir, "sync"));
        symlinkSync(join(target, "config.json"), join(dir, "config.json"));
        const first = await uninstall();
        expect(first.exitCode).toBe(0);
        expect(tree(target)).toEqual(before);
        expect(readdirSync(dir).sort()).toEqual(["config.json", "sync"]);
        expect(first.stdout).toContain("config.json");

        // One level down: the state folder is the link.
        rmSync(dir, { recursive: true, force: true });
        put(dir, { "sync/config.json": OWN["sync/config.json"] });
        symlinkSync(join(target, "sync", "state"), join(dir, "sync", "state"));
        expect((await uninstall()).exitCode).toBe(0);
        expect(tree(target)).toEqual(before);
    });

    it("keeps a config file it cannot place, and says that a key is still in it", async () => {
        put(dir, { ...OWN, "config.json": JSON.stringify({ api_key: "dos_x", theirs: true }) });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(readdirSync(dir)).toEqual(["config.json"]);
        expect(r.stdout).toContain("config.json");
        expect(r.stderr).toContain("API key is still stored");
    });

    it("removes a config file that an editor saved with a byte order mark", async () => {
        for (const encoding of ["utf8", "utf16le"] as const) {
            put(dir, { "config.json": Buffer.from("\uFEFF" + OWN["config.json"], encoding), "device-id.json": "{}" });
            // It is a config the CLI works with every day.
            expect((await cli("config", "get", "default_workspace")).stdout).toBe("ws_1\n");
            const r = await uninstall();
            expect(r.exitCode).toBe(0);
            expect(existsSync(dir)).toBe(false);
            expect(r.stderr).not.toContain("API key");
        }
    });

    it("says that the key is still there when a damaged config file stays, also with --quiet", async () => {
        put(dir, { ...OWN, "config.json": OWN["config.json"].replace("}", ",}") });
        const r = await uninstall("--quiet");
        expect(r.exitCode).toBe(0);
        expect(readdirSync(dir)).toEqual(["config.json"]);
        expect(r.stdout).toBe("");
        expect(r.stderr).toBe(`warning: Your API key is still stored in ${join(dir, "config.json")}. Delete that file if this computer should not keep it.\n`);
    });

    it("names every copy of the config that still holds a key, and only those", async () => {
        const key = `dos_${"0aA".repeat(10)}01`;
        const theirs = {
            "config.json~": OWN["config.json"],
            "config.json.bak": Buffer.from("\uFEFF" + OWN["config.json"], "utf16le").swap16(),
            ".config.json.swp": `b0VIM\0\0\0ad\0\0api_key ${key}\0`,
            "config.old.json": JSON.stringify({ api_key: "", api_base: "https://api.dosya.dev" }),
            "notes.txt": "my keys start with dos_, get one in the settings",
        };
        put(dir, { ...OWN, ...theirs });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(readdirSync(dir).sort()).toEqual(Object.keys(theirs).sort());
        const files = [...r.stderr.matchAll(/^warning: Your API key is still stored in (.*)\. Delete that file/gm)].map(m => m[1]);
        expect(files.sort()).toEqual([".config.json.swp", "config.json.bak", "config.json~"].map(name => join(dir, name)));
        expect(r.stderr).not.toContain(key);
    });

    it("names the file a linked config leads to, which is where the key is", async () => {
        put(base, { "dotfiles/dosya.json": OWN["config.json"] });
        mkdirSync(dir, { recursive: true });
        symlinkSync(join(base, "dotfiles", "dosya.json"), join(dir, "config.json"));
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(existsSync(join(base, "dotfiles", "dosya.json"))).toBe(true);
        expect(r.stderr).toContain(`still stored in ${join(base, "dotfiles", "dosya.json")}.`);
    });

    it.skipIf(process.getuid?.() === 0)("says that a key may be left in what it cannot read or delete", async () => {
        // A file that cannot be read.
        put(dir, OWN);
        chmodSync(join(dir, "config.json"), 0o000);
        const unread = await uninstall("--quiet");
        expect(readdirSync(dir)).toEqual(["config.json"]);
        expect(unread.stderr).toContain(`Your API key may still be stored in ${join(dir, "config.json")}`);

        // A folder nothing can be deleted in, then one that cannot be listed either.
        chmodSync(join(dir, "config.json"), 0o600);
        try {
            chmodSync(dir, 0o500);
            const locked = await uninstall("--quiet");
            expect(locked.exitCode).toBe(1);
            expect(locked.stderr).toContain(`Your API key is still stored in ${join(dir, "config.json")}`);
            chmodSync(dir, 0o100);
            const hidden = await uninstall("--quiet");
            expect(hidden.exitCode).toBe(1);
            expect(hidden.stderr).toContain(`Your API key may still be stored in ${dir}`);
        } finally {
            chmodSync(dir, 0o700);
        }
    });

    it("removes a folder in which only a file manager left its files", async () => {
        put(dir, { ...OWN, ".DS_Store": "\0\0\0\u0001Bud1", "sync/Thumbs.db": "x", "sync/state/desktop.ini": "[.ShellClassInfo]" });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(existsSync(dir)).toBe(false);
        expect(r.stdout).toContain(`Removed ${dir}`);
        expect(named(r.stdout)).toEqual([]);
    });

    it("removes a folder in which only an emptied list of pairs is left", async () => {
        for (const text of ["", "\n", "\uFEFF", "{}", "{\n}\n"]) {
            put(dir, { ...OWN, "sync/config.json": text });
            expect((await uninstall()).exitCode).toBe(0);
            expect({ text, left: existsSync(dir) }).toEqual({ text, left: false });
        }
    });

    it("names what stays by its path", async () => {
        const theirs = { "notes.txt": "x", "src/main.ts": "x", "sync/config.json": "{ \"pairs\": [", "sync/state/mine.json": "{}", "sync/.DS_Store": "x" };
        put(dir, { ...OWN, ...theirs });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(named(r.stdout)).toEqual(["notes.txt", join("src", "/"), join("sync", ".DS_Store"), join("sync", "config.json"), join("sync", "state", "mine.json")]);

        put(dir, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`sync/many-${i}.txt`, "x"])));
        const many = named((await uninstall()).stdout);
        expect(many).toHaveLength(11);
        expect(many[10]).toBe("and 35 more");
    });

    it("takes no empty file and no file of a file manager from a folder that only shares the name", async () => {
        put(dir, { "README.md": "# dosya, the source", "config.json": "{}", "sync/config.json": "", ".DS_Store": "x", "sync/.DS_Store": "x" });
        const before = tree(dir);
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(tree(dir)).toEqual(before);
    });

    it("leaves a file that has the folder's name", async () => {
        put(base, { "xdg/dosya": "a program of theirs" });
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(readFileSync(dir, "utf8")).toBe("a program of theirs");
        expect(r.stdout).toContain("not a folder");
    });

    it("is fine when there is nothing to remove", async () => {
        const r = await uninstall();
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("dosya config removed.");
        expect(r.stdout).not.toContain("Left");
    });

    it("refuses, and deletes nothing, when the config dir is inside the project it runs from", async () => {
        const project = join(base, "project");
        put(project, { ".config/dosya/config.json": OWN["config.json"], ".dosya/config.json": OWN["config.json"], "main.ts": "" });
        const before = tree(project);
        const byXdg = await runCli(["uninstall", "--force"], { XDG_CONFIG_HOME: join(project, ".config") }, { cwd: project });
        const byHome = await runCli(["uninstall", "--force"], { HOME: project }, { cwd: project, unsetEnv: ["XDG_CONFIG_HOME"] });
        for (const [r, name] of [[byXdg, "XDG_CONFIG_HOME"], [byHome, "HOME"]] as const) {
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain(name);
            expect(r.stdout).not.toContain("Removed");
        }
        const after = tree(project);
        for (const rel of Object.keys(before)) expect(after[rel]).toBe(before[rel]);
    });
});
