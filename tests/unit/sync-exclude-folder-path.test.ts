/**
 * A folder ignored by its path (`projects/archive`, `build/*`, `a/b/`) is
 * ignored with everything below it, on both sides.
 *
 * Only the local scan used to stop at such a folder. A server file below it
 * still counted: files that had been synced read as "deleted here" and were
 * deleted on dosya, and a file on both sides failed every run.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import { compileExcludes, pairExcludes, pairId, saveSyncConfig } from "../../src/sync/config";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { describeNewlyIgnored } from "../../src/sync/ignored-records";
import { cycleStatus, exitCodeForStatuses } from "../../src/sync/outcome";
import { loadState } from "../../src/sync/state";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi } from "../helpers/serve-fake-sync-api";
import type { SyncMode, SyncPair } from "../../src/sync/types";

describe("what a pattern covers", () => {
    const covers = (glob: string, path: string, isFolder = false) => compileExcludes([glob], false, "linux")(path, isFolder);

    it.each([
        ["projects/archive", ["projects/archive", "projects/archive/a.txt", "projects/archive/2024/a.txt"],
            ["projects/archive-2.txt", "projects/archived/a.txt", "projects/a.txt", "archive/a.txt", "old/projects/archive/a.txt"]],
        ["build/*", ["build/a.js", "build/sub", "build/sub/deep/a.js"], ["build", "builds/a.js", "app/build/a.js"]],
        ["a/b/", ["a/b/c.txt", "a/b/c/d.txt"], ["a/b", "a/bc/d.txt", "a/c.txt", "x/a/b/c.txt"]],
        ["logs/*.old", ["logs/1.old", "logs/1.old/a.txt"], ["logs/1.new", "logs/x/1.old"]],
        ["logs/**", ["logs/a", "logs/a/b/c"], ["logs", "log/a"]],
        ["**/cache", ["cache", "cache/a", "app/cache", "app/cache/a", "a/b/cache/c/d"], ["cache.txt", "app/cached/a", "mycache/a"]],
        ["**/cache/", ["cache/a", "app/cache/a"], ["cache", "app/cache"]],
        ["**/*.tmp", ["a.tmp", "x/y/a.tmp"], ["a.tmp2", "tmp"]],
        ["src/**/test", ["src/test", "src/test/a", "src/a/b/test/c"], ["test", "src/mytest", "src/a/test.ts"]],
        // Lines that say nothing cover nothing.
        ["\\", [], ["a", "a/b"]],
        ["//", [], ["a", "a/b"]],
        ["docs/draft?", ["docs/draft1", "docs/draft1/a.txt"], ["docs/draft", "docs/draft12"]],
        // A slash at the end means folders only, at any depth when it is the only one.
        ["build/", ["build/a.js", "app/build/sub/a.js"], ["build", "app/build", "builds/a.js"]],
        ["tmp*/", ["tmp1/a", "x/tmp/a"], ["tmp1", "x/tmp-notes.txt"]],
        ["*/", ["a/b"], ["a"]],
        ["/", [], ["a", "a/b"]],
    ])("%s", (glob, inside, outside) => {
        for (const path of inside) expect(covers(glob, path), path).toBe(true);
        for (const path of outside) expect(covers(glob, path), path).toBe(false);
    });

    it.each([
        ["/build", ["build", "build/a.js", "build/sub/a.js"], ["app/build", "app/build/a.js", "builds/a.js"]],
        ["./build", ["build", "build/a.js"], ["app/build/a.js"]],
        ["/build/", ["build/a.js"], ["build", "app/build/a.js"]],
        ["/.env", [".env"], ["app/.env", ".env.local"]],
        ["/projects/archive", ["projects/archive/a.txt"], ["x/projects/archive/a.txt"]],
        ["/*.log", ["a.log"], ["x/a.log"]],
        ["./", [], ["a", "a/b"]],
    ])("a slash in front means the root: %s", (glob, inside, outside) => {
        for (const path of inside) expect(covers(glob, path), path).toBe(true);
        for (const path of outside) expect(covers(glob, path), path).toBe(false);
    });

    it.each([
        // [patterns, ignored, not ignored]
        [["lib/", "!web/src/lib/"], ["lib/a.py", "x/lib/a.py"], ["web/src/lib/api.ts", "web/src/lib/deep/b.ts", "app.py"]],
        [["*.log", "!keep.log"], ["a.log", "x/b.log"], ["keep.log", "x/keep.log"]],
        [["!keep.log", "*.log"], ["keep.log"], []], // the later line decides
        [["*/", "!src/"], ["docs/a.txt"], ["src/a.ts", "a.txt"]],
        [["/*", "!/src/"], ["a.txt", "docs/a.txt", "src"], ["src/a.ts", "src/docs/b.ts"]],
        [["build/*", "!build/keep.txt"], ["build/a.js", "build/sub/keep.txt"], ["build/keep.txt"]],
        // As in a .gitignore: nothing comes back from inside an ignored folder.
        [["build/", "!build/keep.txt"], ["build/a.js", "build/keep.txt"], []],
        [["*.log", "!keep.log", "x/"], ["x/keep.log"], ["keep.log"]],
        [["!"], [], ["a", "!"]],
        [["\\!note.txt"], ["!note.txt", "x/!note.txt"], ["note.txt"]],
    ])("exceptions: %j", (globs, inside, outside) => {
        const isExcluded = compileExcludes(globs, false, "linux");
        for (const path of inside) expect(isExcluded(path), path).toBe(true);
        for (const path of outside) expect(isExcluded(path), path).toBe(false);
    });

    it("an exception that never applies changes no answer", () => {
        const names = ["a", "b", "ab", "a.log", "build", "src"];
        const globs = ["a", "b/", "a/b", "a/b/", "/a", "*.log", "build/*", "**/src", "a**b", "src/**", "?b", "*/"];
        const paths = names.flatMap(x => [x, ...names.flatMap(y => [`${x}/${y}`, ...names.map(z => `${x}/${y}/${z}`)])]);
        for (const g of globs) for (const h of globs) {
            const [plain, withException] = [compileExcludes([g, h], true, "win32"), compileExcludes([g, "!never-there", h], true, "win32")];
            for (const path of paths) if (plain(path) !== withException(path)) throw new Error(`${g} ${h}: ${path}`);
        }
    });

    it.each([
        ["node_modules", ["node_modules", "node_modules/x/y", "app/node_modules/x"], ["node_modules_old/x", "my_node_modules"]],
        ["*.log", ["a.log", "deep/er/a.log", "a.log/inside"], ["a.log.txt", "log"]],
        ["draft?.txt", ["draft1.txt", "x/draft2.txt"], ["draft.txt", "draft12.txt"]],
        ["foo**bar", ["foobar", "x/foo-bar", "foo/x/bar"], ["foo", "bar"]],
    ])("a name matches at any depth, as before: %s", (glob, inside, outside) => {
        for (const path of inside) expect(covers(glob, path), path).toBe(true);
        for (const path of outside) expect(covers(glob, path), path).toBe(false);
    });

    it("the folder itself is covered too, so it is not opened", () => {
        for (const glob of ["a/b/", "b/", "a/b", "b", "a/b/*"]) expect(covers(glob, "a/b", true), glob).toBe(true);
        for (const glob of ["a/c/", "c/", "a/b/c", "a/b/*.log"]) expect(covers(glob, "a/b", true), glob).toBe(false);
    });

    it("the server's spelling does not get past it where the disk folds names", () => {
        const folds = compileExcludes(["projects/archive"], true, "win32");
        for (const path of ["Projects/ARCHIVE/a.txt", "projects/archive./a.txt", "projects/archive::$DATA/a.txt"]) expect(folds(path), path).toBe(true);
        expect(compileExcludes(["projects/archive"], false, "linux")("Projects/ARCHIVE/a.txt")).toBe(false);
    });
});

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
let seq = 0;
const savedXdg = process.env.XDG_CONFIG_HOME;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_efp_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => {
    mkdirSync(dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), body);
};
function here(dir = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of readdirSync(at(dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) Object.assign(out, here(rel));
        else if (e.name !== ".dosyaignore") out[rel] = readFileSync(at(rel), "utf8");
    }
    return out;
}
function onDosya(): Record<string, string> {
    return Object.fromEntries([...api.paths()].map(([rel, id]) => [rel, new TextDecoder().decode(api.objects.get(id)!)]));
}
const run = (pair: SyncPair): Promise<CycleResult> => runCycle(client, pair, false, undefined, { retryPermanent: true });

/** Nothing planned, nothing said, exit 0. */
async function expectSilent(pair: SyncPair, runs = 2): Promise<void> {
    for (let i = 0; i < runs; i++) {
        const res = await run(pair);
        expect(res.plan).toEqual([]);
        expect(res.failures).toEqual([]);
        expect(res.diverged).toEqual([]);
        expect(res.heldBack.count).toBe(0);
        expect(exitCodeForStatuses([cycleStatus(res)])).toBe(EXIT.OK);
    }
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-efp-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-efp-src-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

const TREE = {
    "keep.txt": "stays", "projects/now.txt": "current",
    "projects/archive/old.txt": "old one", "projects/archive/2024/older.txt": "older one",
};
const covered = (rel: string) => rel.startsWith("projects/archive/");

describe("files that were in sync before their folder was ignored", () => {
    for (const syncMode of ["two-way", "push", "push-safe", "pull", "pull-safe"] as SyncMode[]) {
        for (const pattern of ["projects/archive", "projects/archive/*", "projects/archive/", "archive/", "projects/arch*"]) {
            it(`${syncMode}, ${pattern}: they are forgotten, and deleted on neither side`, async () => {
                for (const [rel, body] of Object.entries(TREE)) write(rel, body);
                const pair = makePair({ syncMode: "two-way" });
                expect((await run(pair)).failures).toEqual([]);

                pair.syncMode = syncMode;
                pair.excludes = [pattern];
                await expectSilent(pair);
                expect(here()).toEqual(TREE);
                expect(onDosya()).toEqual(TREE);
                expect(Object.values(loadState(pair.id).files).map(r => r.localPath).sort()).toEqual(["keep.txt", "projects/now.txt"]);

                // What happens to them on one side stays on that side.
                rmSync(at("projects/archive/old.txt"));
                api.files.delete(api.paths().get("projects/archive/2024/older.txt")!);
                write("projects/archive/mine.txt", "only here");
                api.addRemoteFile("projects/archive/theirs/new.txt", "only on dosya");
                await expectSilent(pair);
                expect(Object.keys(here()).filter(covered).sort()).toEqual(["projects/archive/2024/older.txt", "projects/archive/mine.txt"]);
                expect(Object.keys(onDosya()).filter(covered).sort()).toEqual(["projects/archive/old.txt", "projects/archive/theirs/new.txt"]);
            });
        }
    }

    it("more of them than sync would delete without asking: still nothing to say", async () => {
        const pair = makePair();
        write("keep.txt", "stays");
        for (let i = 0; i < 20; i++) write(`projects/archive/${i}.txt`, `old ${i}`);
        await run(pair);
        write(".dosyaignore", "# old projects\nprojects/archive\n");
        await expectSilent(pair);
        expect(Object.keys(onDosya()).length).toBe(21);
        expect(Object.keys(here()).length).toBe(21);
    });

    it("no longer ignored: both sides are compared afresh, and nothing is deleted", async () => {
        for (const [rel, body] of Object.entries(TREE)) write(rel, body);
        const pair = makePair({ conflictStrategy: "keep-both" });
        await run(pair);
        pair.excludes = ["projects/archive"];
        await run(pair);
        rmSync(at("projects/archive/old.txt"));
        pair.excludes = [];
        const res = await run(pair);
        expect(res.plan.map(a => `${a.kind} ${"relPath" in a ? a.relPath : ""}`)).toEqual(["download-new projects/archive/old.txt"]);
        expect(here()).toEqual(TREE);
        expect(onDosya()).toEqual(TREE);
        await expectSilent(pair);
    });
});

describe("a file under an ignored path on both sides", () => {
    for (const pattern of ["projects/archive", "projects/*", "projects/"]) {
        it(`${pattern}: is left alone, without a word`, async () => {
            write("keep.txt", "stays");
            write("projects/archive/same.txt", "the same");
            write("projects/archive/other.txt", "mine");
            api.addRemoteFile("projects/archive/same.txt", "the same");
            api.addRemoteFile("projects/archive/other.txt", "theirs");
            const pair = makePair({ excludes: [pattern] });
            expect((await run(pair)).plan.map(a => a.kind)).toEqual(["upload-new"]); // keep.txt
            await expectSilent(pair);
            expect(here()["projects/archive/other.txt"]).toBe("mine");
            expect(onDosya()["projects/archive/other.txt"]).toBe("theirs");
        });
    }

    it("an ignored folder is not even opened", async () => {
        if (process.platform === "win32" || process.getuid?.() === 0) return;
        write("keep.txt", "stays");
        write("private/locked/a.txt", "x");
        chmodSync(at("private/locked"), 0o000);
        try {
            for (const pattern of ["private/locked", "private/locked/", "locked/", "private/*"]) {
                const pair = makePair({ excludes: [pattern] });
                await run(pair);
                const res = await run(pair);
                expect(res.unreadable, pattern).toEqual([]);
                expect(exitCodeForStatuses([cycleStatus(res)]), pattern).toBe(EXIT.OK);
            }
        } finally {
            chmodSync(at("private/locked"), 0o755);
        }
    });
});

describe("an exception in the ignore file", () => {
    for (const syncMode of ["two-way", "push"] as SyncMode[]) {
        it(`${syncMode}: a folder that is let back in stays backed up`, async () => {
            write(".dosyaignore", "__pycache__/\nbuild/\nlib/\n!web/src/lib/\n.venv/\n");
            write("app.py", "print(1)");
            write("lib/out.py", "built");
            write("web/src/lib/api.ts", "one");
            const pair = makePair({ syncMode });
            await run(pair);
            write("web/src/lib/api.ts", "a week of work");
            write("web/src/lib/new.ts", "new");
            await run(pair);
            await expectSilent(pair);
            expect(onDosya()).toEqual({ "app.py": "print(1)", "web/src/lib/api.ts": "a week of work", "web/src/lib/new.ts": "new" });
        });
    }

    it("lets none of the names back in that sync never touches", () => {
        write(".dosyaignore", "!.git\n!.git/\n!*.dosya-upload\n!.dosyaignore\n");
        const isExcluded = pairExcludes({ local: root, excludes: ["!.git"] });
        for (const path of [".git/hooks/pre-commit", "a.txt.dosya-upload", ".dosyaignore"]) expect(isExcluded(path), path).toBe(true);
    });

    it("--exclude has the last word over the ignore file", () => {
        write(".dosyaignore", "*.tmp\n!keep.log\n");
        const isExcluded = pairExcludes({ local: root, excludes: ["*.log", "!keep.tmp"] });
        expect(["keep.log", "a.log", "a.tmp", "keep.tmp"].map(path => isExcluded(path))).toEqual([true, true, true, false]);
    });
});

describe("files that were synced before and are ignored now", () => {
    it("are named once, by a dry run too, and the run ends with 0", async () => {
        for (const [rel, body] of Object.entries(TREE)) write(rel, body);
        const pair = makePair();
        await run(pair);
        write(".dosyaignore", "archive/\n");
        const names = ["projects/archive/2024/older.txt", "projects/archive/old.txt"];
        for (let i = 0; i < 2; i++) expect((await runCycle(client, pair, true)).newlyIgnored).toEqual(names);
        const res = await run(pair);
        expect(res.newlyIgnored).toEqual(names);
        expect(exitCodeForStatuses([cycleStatus(res)])).toBe(EXIT.OK);
        expect(describeNewlyIgnored(res.newlyIgnored)).toContain("2 files that were synced before are now ignored: projects/archive/2024/older.txt, projects/archive/old.txt.");
        expect((await run(pair)).newlyIgnored).toEqual([]);
        expect(describeNewlyIgnored([])).toBeNull();
        expect(describeNewlyIgnored(["a.txt"])).toContain("1 file that was synced before is now ignored: a.txt.");
    });

    for (const pattern of ["docs/", "docs"]) {
        for (const syncMode of ["push", "push-safe"] as SyncMode[]) {
            for (const how of ["updated", "replaced"]) {
                it(`${syncMode}, ${pattern} taken out again: an old copy does not go over the version ${how} on dosya meanwhile`, async () => {
                    write("keep.txt", "stays");
                    write("docs/a.txt", "old");
                    write("docs/b.txt", "same");
                    const pair = makePair({ syncMode });
                    await run(pair);
                    pair.excludes = [pattern];
                    for (let i = 0; i < 2; i++) await run(pair);
                    if (how === "updated") api.updateRemoteFile(api.paths().get("docs/a.txt")!, "the newer version");
                    else api.replaceRemoteFile("docs/a.txt", "the newer version");
                    await expectSilent(pair);
                    pair.excludes = [];
                    for (let i = 0; i < 2; i++) {
                        const res = await run(pair);
                        expect(res.plan).toEqual([]);
                        expect(res.diverged.map(d => d.relPath)).toEqual(["docs/a.txt"]);
                    }
                    expect(onDosya()["docs/a.txt"]).toBe("the newer version");
                    write("docs/a.txt", "edited here");
                    await run(pair);
                    await expectSilent(pair);
                    expect(onDosya()["docs/a.txt"]).toBe("edited here");
                });
            }
        }

        it(`pull, ${pattern} taken out again: an edit made here meanwhile stays`, async () => {
            write("docs/a.txt", "old");
            const pair = makePair();
            await run(pair);
            Object.assign(pair, { syncMode: "pull", excludes: [pattern] });
            await run(pair);
            write("docs/a.txt", "my edit");
            await run(pair);
            pair.excludes = [];
            await run(pair);
            await run(pair);
            expect(here()).toEqual({ "docs/a.txt": "my edit" });
        });

        it(`two-way, ${pattern} taken out again: what was deleted on one side meanwhile is deleted on neither`, async () => {
            for (const name of ["a", "b", "c", "d"]) write(`docs/${name}.txt`, name);
            const pair = makePair();
            await run(pair);
            pair.excludes = [pattern];
            await run(pair);
            rmSync(at("docs/a.txt"));
            api.files.delete(api.paths().get("docs/b.txt")!);
            const moved = api.paths().get("docs/c.txt")!;
            api.moveRemoteFile(moved, "c.txt");
            await run(pair);
            pair.excludes = [];
            await run(pair);
            await expectSilent(pair);
            expect(here()).toEqual({ "docs/a.txt": "a", "docs/b.txt": "b", "docs/c.txt": "c", "c.txt": "c", "docs/d.txt": "d" });
            expect(onDosya()).toEqual(here());
        });
    }
});

describe("patterns written on Windows", () => {
    const pair = (excludes: string[]) => ({ local: root, excludes });

    it("a backslash separates folders there", () => {
        const isExcluded = pairExcludes(pair(["projects\\archive", "build\\"]), "win32");
        for (const path of ["projects/archive/a.txt", "projects/archive/2024/a.txt", "app/build/a.js"]) expect(isExcluded(path), path).toBe(true);
        expect(isExcluded("projects/a.txt")).toBe(false);
    });

    it("the ignore file reads the same", () => {
        write(".dosyaignore", "projects\\archive\r\n");
        expect(pairExcludes(pair([]), "win32")("projects/archive/a.txt")).toBe(true);
    });

    it("elsewhere it is part of a name", () => {
        const isExcluded = pairExcludes(pair(["odd\\name.txt"]), "darwin");
        expect(isExcluded("x/odd\\name.txt")).toBe(true);
        expect(isExcluded("odd/name.txt")).toBe(false);
    });
});

describe("the commands", () => {
    const line = (out: string, word: string) => out.split("\n").filter(l => l.includes(word));

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("verify --pair leaves out the same folder, and names the folder", async () => {
        write("keep.txt", "stays");
        for (let i = 0; i < 3; i++) write(`node_modules/p${i}/index.js`, "x");
        write("lost+found/a.txt", "x");
        const pair = makePair({ id: pairId(root, "ws_test:"), excludes: ["lost+found/", "node_modules/"] });
        await run(pair);
        saveSyncConfig({ pairs: [pair] });
        const server = serveFakeSyncApi(api);
        chmodSync(at("lost+found"), 0o000);
        try {
            const res = await runCli(["verify", "--pair", pair.id], { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test" });
            expect(line(res.stdout + res.stderr, "ignored")).toEqual(["  2 ignored (lost+found, node_modules)"]);
            expect(res.exitCode).toBe(EXIT.OK);
        } finally {
            chmodSync(at("lost+found"), 0o755);
            server.stop();
        }
    });

    it("sync run says once that files of the folder are ignored now, and ends with 0", async () => {
        for (const [rel, body] of Object.entries(TREE)) write(rel, body);
        const pair = makePair({ id: pairId(root, "ws_test:") });
        await run(pair);
        write(".dosyaignore", "projects/archive\n");
        saveSyncConfig({ pairs: [pair] });
        const server = serveFakeSyncApi(api);
        try {
            const sync = (...flags: string[]) => runCli(["sync", "run", ...flags], { XDG_CONFIG_HOME: cfg, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_test" });
            const dry = await sync("--dry-run", "--json");
            expect(JSON.parse(dry.stdout)[0].newly_ignored).toEqual(["projects/archive/2024/older.txt", "projects/archive/old.txt"]);
            const res = await sync();
            expect(res.exitCode).toBe(EXIT.OK);
            expect(line(res.stdout + res.stderr, "archive")).toEqual([expect.stringContaining("2 files that were synced before are now ignored")]);
            const again = await sync();
            expect(again.exitCode).toBe(EXIT.OK);
            expect(line(again.stdout + again.stderr, "archive")).toEqual([]);
            expect(onDosya()).toEqual(TREE);
            expect(existsSync(at("projects/archive/old.txt"))).toBe(true);
        } finally {
            server.stop();
        }
    });
});
