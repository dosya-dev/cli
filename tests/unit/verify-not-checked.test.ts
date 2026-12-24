/**
 * People run `dosya verify` before they delete the local copy, so it has to
 * name every local path it did not compare. One that may hold files dosya
 * does not have makes the run partial (exit 6).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { uncheckedPaths } from "../../src/commands/verify";
import { pairId } from "../../src/sync/config";
import { MAX_DEPTH, MAX_FILE_SIZE } from "../../src/sync/scan";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const isRoot = process.getuid?.() === 0; // root reads a mode-0 path anyway

/** What dosya holds: path in the verified folder -> content. */
let onDosya: Record<string, string> = {};
let server: ReturnType<typeof Bun.serve>;
let home: string;

function snapshot() {
    const folders = new Map<string, { id: string; name: string; parent_id: string | null }>();
    const folderId = (path: string): string | null => {
        if (path === ".") return null;
        const parent = folderId(dirname(path));
        if (!folders.has(path)) folders.set(path, { id: `fld_${folders.size}`, name: path.split("/").pop()!, parent_id: parent });
        return folders.get(path)!.id;
    };
    const files = Object.entries(onDosya).map(([path, body], i) => ({
        id: `file_${i}`, name: path.split("/").pop()!, folder_id: folderId(dirname(path)),
        size_bytes: Buffer.byteLength(body), mime_type: null, updated_at: 1, current_version: 1,
        content_hash: sha(body), hash_status: "ok",
    }));
    return { ok: true, files, folders: [...folders.values()], nextCursor: null, hasMore: false };
}

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            if (new URL(req.url).pathname === "/api/sync/snapshot") return Response.json(snapshot());
            return Response.json({ ok: false, error: "unhandled" }, { status: 404 });
        },
    });
    home = mkdtempSync(join(tmpdir(), "dosya-verify-"));
});
afterAll(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
});
beforeEach(() => { onDosya = { "a.txt": "A", "sub/b.txt": "B" }; });

/** A local folder with the two files dosya holds as well. */
function localFolder(extra: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(home, "tree-"));
    for (const [rel, body] of Object.entries({ "a.txt": "A", "sub/b.txt": "B", ...extra })) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), body);
    }
    return dir;
}

const env = (extra: Record<string, string> = {}) => ({
    DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test", ...extra,
});
const verify = (dir: string, ...flags: string[]) => runCli(["verify", dir, "ws_t:", ...flags], env());

describe("verify names what it did not check", () => {
    it("nothing left out: the output says nothing about it", async () => {
        const dir = localFolder();
        const text = await verify(dir, "--strict");
        expect(text.stdout).toBe(`Checked 2 file(s) in ${dir} against ws_t:\n  2 identical (SHA-256)\n  0 different\n  0 missing on dosya\n`);
        expect(text.stderr).toBe("");
        expect(text.exitCode).toBe(0);
        const json = JSON.parse((await verify(dir, "--json")).stdout);
        expect(json).toMatchObject({ ok: true, checked: 2, local_incomplete: false, skipped: [] });
    });

    it("symbolic links are listed, and --strict makes them fail the check", async () => {
        const dir = localFolder();
        symlinkSync(join(home, "elsewhere.txt"), join(dir, "link.txt"));
        symlinkSync(join(dir, "sub"), join(dir, "linked-folder"));

        const text = await verify(dir);
        expect(text.stdout).toContain("2 identical (SHA-256)");
        expect(text.stdout).toContain("2 not checked");
        expect(text.stdout).toContain("link.txt (symlink or special file");
        expect(text.stdout).toContain("linked-folder (symlink or special file");
        expect(text.exitCode).toBe(0);

        const json = await verify(dir, "--json");
        expect(json.exitCode).toBe(0);
        expect(JSON.parse(json.stdout)).toMatchObject({
            ok: true,
            skipped: [{ path: "link.txt", reason: "not-regular" }, { path: "linked-folder", reason: "not-regular" }],
        });

        const strict = await verify(dir, "--strict");
        expect(strict.exitCode).toBe(6);
        expect(strict.stderr).toContain("link.txt (symlink or special file");
        const strictJson = await verify(dir, "--strict", "--json");
        expect(strictJson.exitCode).toBe(6);
        expect(JSON.parse(strictJson.stdout)).toMatchObject({ ok: false, skipped: [{ path: "link.txt" }, { path: "linked-folder" }] });
    });

    it("--quiet stays silent about links that do not fail the check", async () => {
        const dir = localFolder();
        symlinkSync(join(dir, "a.txt"), join(dir, "link.txt"));
        const quiet = await verify(dir, "--quiet");
        expect([quiet.exitCode, quiet.stdout, quiet.stderr]).toEqual([0, "", ""]);
        const strict = await verify(dir, "--quiet", "--strict");
        expect(strict.exitCode).toBe(6);
        expect(strict.stderr).toContain("link.txt");
    });

    it("a long list is cut, the count is not", async () => {
        const dir = localFolder();
        for (let i = 100; i < 160; i++) symlinkSync("a.txt", join(dir, `link-${i}`));
        const text = await verify(dir);
        expect(text.stdout).toContain("60 not checked");
        expect(text.stdout.match(/link-\d+ \(/g)?.length).toBe(50);
        expect(text.stdout).toContain("...and 10 more (use --json for the full list)");
        expect(JSON.parse((await verify(dir, "--json")).stdout).skipped.length).toBe(60);
    });

    it.skipIf(isRoot)("a folder that cannot be read is named, exit 6", async () => {
        const dir = localFolder({ "locked/c.txt": "C" });
        chmodSync(join(dir, "locked"), 0);
        try {
            const text = await verify(dir);
            expect(text.exitCode).toBe(6);
            expect(text.stdout).toContain("1 not checked");
            expect(text.stderr).toContain("locked (could not be read)");
            const json = JSON.parse((await verify(dir, "--json")).stdout);
            expect(json).toMatchObject({ ok: false, local_incomplete: true, skipped: [{ path: "locked", reason: "unreadable" }] });
        } finally {
            chmodSync(join(dir, "locked"), 0o755);
        }
        chmodSync(dir, 0);
        try {
            const all = await verify(dir);
            expect(all.exitCode).toBe(6);
            expect(all.stderr).toContain("  . (could not be read)");
        } finally {
            chmodSync(dir, 0o755);
        }
    });

    it.skipIf(isRoot)("a file that cannot be opened does not stop the check of the others", async () => {
        onDosya["private.txt"] = "P";
        const dir = localFolder({ "private.txt": "P", "z-missing.txt": "Z" });
        chmodSync(join(dir, "private.txt"), 0);
        const run = await verify(dir, "--json");
        expect(run.exitCode).toBe(6);
        expect(JSON.parse(run.stdout)).toMatchObject({
            ok: false, checked: 3, local_incomplete: true,
            summary: { identical: 2, different: 0, missing: 1 },
            missing: ["z-missing.txt"],
            skipped: [{ path: "private.txt", reason: "unreadable" }],
        });
        const text = await verify(dir);
        expect(text.stderr).toContain("private.txt (could not be read)");
        expect(text.exitCode).toBe(6);
    });

    it("a folder nested too deep and a file that is too large are named, exit 6", async () => {
        const deep = Array.from({ length: MAX_DEPTH + 1 }, (_, i) => `d${i}`).join("/");
        const dir = localFolder({ [`${deep}/lost.txt`]: "L", "huge.bin": "" });
        try {
            truncateSync(join(dir, "huge.bin"), MAX_FILE_SIZE + 1); // sparse, takes no space
            const json = await verify(dir, "--json");
            expect(json.exitCode).toBe(6);
            expect(JSON.parse(json.stdout)).toMatchObject({
                ok: false, checked: 2,
                skipped: [{ path: deep, reason: "too-deep" }, { path: "huge.bin", reason: "too-large" }],
            });
            const text = await verify(dir);
            expect(text.exitCode).toBe(6);
            expect(text.stderr).toContain(`${deep} (folder nested too deep)`);
            expect(text.stderr).toContain("huge.bin (file over 100 GB)");
        } finally {
            rmSync(join(dir, "huge.bin"), { force: true });
        }
    });

    it("says which names the ignore rules left out", async () => {
        const dir = localFolder({ ".git/HEAD": "ref", "sub/.DS_Store": "x", ".DS_Store": "x", "notes.tmp": "t", ".dosyaignore": "*.tmp\n" });
        const text = await verify(dir);
        expect(text.exitCode).toBe(0);
        expect(text.stdout).toContain("5 ignored");
        expect(text.stdout).toContain(".git");
        expect(text.stdout).toContain("notes.tmp");
        const json = JSON.parse((await verify(dir, "--json", "--strict")).stdout);
        expect(json).toMatchObject({ ok: true, skipped: [], ignored: [".DS_Store", ".dosyaignore", ".git", "notes.tmp", "sub/.DS_Store"] });
    });

    it("--pair reports the same", async () => {
        const dir = localFolder({ "keep.log": "l" });
        symlinkSync("a.txt", join(dir, "link.txt"));
        const xdg = mkdtempSync(join(home, "xdg-"));
        mkdirSync(join(xdg, "dosya/sync"), { recursive: true });
        writeFileSync(join(xdg, "dosya/sync/config.json"), JSON.stringify({ pairs: [{
            id: "a1b2c3d4e5f6", local: dir, remoteWorkspaceId: "ws_t", remoteFolderId: null, syncMode: "push-safe",
            conflictStrategy: "last-write-wins", excludes: ["*.log"], pollIntervalMs: 1000, oneFileSystem: true,
        }] }));
        const run = await runCli(["verify", "--pair", "a1b2c3d4e5f6", "--json"], env({ XDG_CONFIG_HOME: xdg }));
        expect(run.exitCode).toBe(0);
        expect(JSON.parse(run.stdout)).toMatchObject({
            ok: true, checked: 2, skipped: [{ path: "link.txt", reason: "not-regular" }], ignored: ["keep.log"],
        });
    });
});

describe("what a path that was left out means for the result", () => {
    const scan = {
        unreadable: ["", "private.txt"],
        skipped: [
            { path: "disk", reason: "other-filesystem" as const },
            { path: "link", reason: "not-regular" as const },
        ],
    };
    const names = (opts: { strict: boolean; oneFileSystem?: boolean }) => {
        const { unproven, harmless } = uncheckedPaths(scan, opts);
        return { unproven: unproven.map(u => u.path), harmless: harmless.map(u => u.path) };
    };

    it("another disk counts, unless the pair was told to stay on one", () => {
        expect(names({ strict: false })).toEqual({ unproven: [".", "private.txt", "disk"], harmless: ["link"] });
        expect(names({ strict: false, oneFileSystem: true })).toEqual({ unproven: [".", "private.txt"], harmless: ["disk", "link"] });
        expect(names({ strict: true, oneFileSystem: true })).toEqual({ unproven: [".", "private.txt", "link"], harmless: ["disk"] });
    });

    it("a reason the check does not know is never harmless", () => {
        const odd = { unreadable: [], skipped: [{ path: "x", reason: "brand-new" as never }] };
        expect(uncheckedPaths(odd, { strict: false, oneFileSystem: true }).unproven.map(u => u.path)).toEqual(["x"]);
    });
});

describe("what a sync pair leaves out", () => {
    /** A folder with a pair that leaves out *.key, and the settings folder that lists it. */
    function paired(extra: Record<string, string>): { dir: string; id: string; settings: Record<string, string> } {
        const dir = localFolder(extra);
        const xdg = mkdtempSync(join(home, "xdg-"));
        const id = pairId(dir, "ws_t:");
        mkdirSync(join(xdg, "dosya", "sync"), { recursive: true });
        writeFileSync(join(xdg, "dosya", "sync", "config.json"), JSON.stringify({ pairs: [{
            id, local: dir, remoteWorkspaceId: "ws_t", remoteFolderId: null, syncMode: "push-safe", conflictStrategy: "last-write-wins", excludes: ["*.key"], pollIntervalMs: 15000,
        }] }));
        return { dir, id, settings: env({ XDG_CONFIG_HOME: xdg }) };
    }

    it("is left out on dosya too, so --strict passes, and is still named", async () => {
        onDosya["old.key"] = "K";
        const { id, settings } = paired({ "private.key": "P" });
        const r = await runCli(["verify", "--pair", id, "--strict", "--json"], settings);
        expect(r.exitCode).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, only_on_dosya: [], ignored: ["old.key", "private.key"] });
        onDosya["other.txt"] = "O";
        expect((await runCli(["verify", "--pair", id, "--strict"], settings)).exitCode).toBe(6);
    });

    it("is still missing without --pair, which names the pair", async () => {
        const { dir, id, settings } = paired({ "private.key": "P", "new.txt": "N" });
        const r = await runCli(["verify", dir, "ws_t:"], settings);
        expect(r.exitCode).toBe(6);
        expect(r.stderr).toContain("private.key");
        expect(r.stderr).toContain(`1 of the missing files is left out by the exclude rules of your sync pair ${id}`);
        const json = await runCli(["verify", dir, "ws_t:", "--json"], settings);
        expect(JSON.parse(json.stdout).missing).toEqual(["new.txt", "private.key"]);
        expect(json.stderr).not.toContain("exclude rules");
        const other = await runCli(["verify", localFolder({ "private.key": "P" }), "ws_t:"], settings);
        expect(other.stderr).not.toContain("exclude rules");
    });
});
