/**
 * Regression (bounty recheck 2026-11-11): the case-folding fix for `.GIT` and
 * `.DOSYAIGNORE` (fb9eedc01) still let other spellings of an excluded path
 * through:
 *
 * - Windows aliases: `GIT~1` (8.3 short name), `.git::$INDEX_ALLOCATION`
 *   (NTFS stream), `.git.` / `.git ` (trailing dot or space), device names.
 *   A download-new into a file that did not exist yet passed the existence
 *   check and landed in `.git\hooks` (the CVE-2019-1352 shape).
 * - Unicode aliases on APFS: `.do\u017Fyaignore` (LONG S), the KELVIN SIGN, and NFD
 *   spellings were not matched by the excludes.
 *
 * Fixed in three layers, each tested here: the local sinks refuse Windows
 * alias segments (safe-path), excludes match on an NFC + Unicode-folded form
 * (config), and the executor resolves the real on-disk location of the
 * target's deepest existing ancestor and matches that against the excludes
 * before any download or move. Downloads also stream into an exclusively
 * created temp file instead of whatever sits at `<name>.dosya-partial`.
 *
 * Platform-specific rules take an explicit platform argument, the same way
 * compileExcludes takes caseInsensitive, so every case runs on every host.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, readdirSync, closeSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
    isSafeLocalRelPath, resolveWithinRoot, resolveRealWithinRoot, unsafeWindowsSegment,
    realRelPath, landsInExcluded, openExclusiveTemp,
} from "../../src/sync/safe-path";
import { compileExcludes, foldForMatch, DEFAULT_IGNORES } from "../../src/sync/config";
import { applyActions } from "../../src/sync/executor";
import type { SyncAction, SyncPair } from "../../src/sync/types";

const base = join(tmpdir(), "dosya-alias-bypass-test");
const root = join(base, "syncroot");
const outside = join(base, "outside.txt");
const REMOTE_PAYLOAD = "#!/bin/sh\nprintf HOOK-RAN > hook-proof.txt\n";

let server: ReturnType<typeof Bun.serve>;
let fakeRemote: any;
let pair: SyncPair;

beforeEach(() => {
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, "tracked.txt"), "TRACKED", "utf8");
    writeFileSync(outside, "OUTSIDE", "utf8");
    server = Bun.serve({ port: 0, fetch: () => new Response(REMOTE_PAYLOAD) });
    const url = `http://127.0.0.1:${server.port}/blob`;
    fakeRemote = { async downloadUrls(ids: string[]) { return ids.map(id => ({ fileId: id, url, size: REMOTE_PAYLOAD.length })); } };
    pair = {
        id: "t", local: root, remoteWorkspaceId: "ws", remoteFolderId: null,
        syncMode: "pull-safe", conflictStrategy: "keep-both", excludes: [], pollIntervalMs: 0,
    };
});

afterEach(() => {
    server.stop(true);
    rmSync(base, { recursive: true, force: true });
});

function fsIsCaseInsensitive(): boolean {
    return existsSync(join(root, ".GIT"));
}

describe("Windows alias segments are refused at the local sinks", () => {
    const aliases = [
        "GIT~1/hooks/pre-commit",
        ".git::$INDEX_ALLOCATION/hooks/pre-commit",
        ".git:stream",
        ".git./hooks/pre-commit",
        ".git /hooks/pre-commit",
        "CON",
        "nul.txt",
        "docs/Com1.log",
        "LPT9",
        "aux .txt",
        "com\u00B9",
    ];

    it("refuses every alias on win32", () => {
        for (const p of aliases) {
            expect(isSafeLocalRelPath(p, "win32")).toBe(false);
            expect(resolveWithinRoot(root, p, "win32")).toBeNull();
            expect(resolveRealWithinRoot(root, p, "win32")).toBeNull();
        }
    });

    it("names the offending segment", () => {
        expect(unsafeWindowsSegment("GIT~1")).toContain("8.3");
        expect(unsafeWindowsSegment(".git::$INDEX_ALLOCATION")).toContain(":");
        expect(unsafeWindowsSegment(".git.")).toContain("dot or space");
        expect(unsafeWindowsSegment("NUL.txt")).toContain("device");
    });

    it("keeps ordinary names on win32", () => {
        for (const p of ["report.txt", "a/b/c.txt", ".gitignore", "Console.txt", "con-notes.txt", "COM10", "x.y.z", "a~b.txt"]) {
            expect(isSafeLocalRelPath(p, "win32")).toBe(true);
        }
    });

    it("leaves POSIX hosts alone, where these are ordinary names", () => {
        // ':' and trailing dots are legal and cannot alias on macOS or Linux;
        // refusing them would break syncs of files like "10:30 standup.txt".
        for (const p of ["10:30 standup.txt", "file.", "GIT~1/notes.txt", "CON"]) {
            expect(isSafeLocalRelPath(p, "darwin")).toBe(true);
            expect(isSafeLocalRelPath(p, "linux")).toBe(true);
        }
    });

    it("still refuses traversal on every platform", () => {
        expect(isSafeLocalRelPath("../escape.txt", "linux")).toBe(false);
        expect(isSafeLocalRelPath("..\\escape.txt", "win32")).toBe(false);
    });
});

describe("excludes match NFC + Unicode-folded spellings", () => {
    const ci = compileExcludes([...DEFAULT_IGNORES, "caf\u00E9", "kit"], true, "darwin");
    const cs = compileExcludes([...DEFAULT_IGNORES, "caf\u00E9", "kit"], false, "linux");
    const win = compileExcludes([...DEFAULT_IGNORES, "secret.txt"], true, "win32");

    it("folds LONG S, KELVIN SIGN and multi-letter case folds when the filesystem folds case", () => {
        expect(ci(".do\u017Fyaignore")).toBe(true);           // LONG S folds to s
        expect(ci(".DO\u017FYAIGNORE")).toBe(true);
        expect(ci("\u212Ait/readme.md")).toBe(true);          // KELVIN SIGN folds to k
        expect(foldForMatch("STRA\u00DFE", true)).toBe(foldForMatch("strasse", true));
        expect(ci("notes.txt")).toBe(false);
    });

    it("matches an NFD spelling of an NFC exclude, and the other way round", () => {
        expect(ci("cafe\u0301/x.txt")).toBe(true);
        expect(cs("cafe\u0301/x.txt")).toBe(true);
        const nfdPattern = compileExcludes(["cafe\u0301"], false, "linux");
        expect(nfdPattern("caf\u00E9")).toBe(true);
    });

    it("keeps exact case on a case-sensitive filesystem", () => {
        expect(cs(".do\u017Fyaignore")).toBe(false);
        expect(cs(".GIT/hooks/pre-commit")).toBe(false);
        expect(cs(".git/hooks/pre-commit")).toBe(true);
    });

    it("drops Windows stream suffixes and trailing dots or spaces before matching", () => {
        expect(win(".git::$INDEX_ALLOCATION/hooks/pre-commit")).toBe(true);
        expect(win(".git./hooks/pre-commit")).toBe(true);
        expect(win(".GIT /hooks/pre-commit")).toBe(true);
        expect(win("secret.txt:hidden")).toBe(true);
        expect(win("SECRET.TXT.")).toBe(true);
        expect(win("public.txt")).toBe(false);
    });

    it("does not strip a glob, so `*.` stays a narrow pattern", () => {
        const dotGlob = compileExcludes(["*."], true, "win32");
        expect(dotGlob("readme.md")).toBe(false);
    });
});

describe("the real on-disk path of the target is checked against the excludes", () => {
    // Case-SENSITIVE predicate on purpose: the realpath layer must catch an
    // alias even when the excludes themselves do not.
    const exact = compileExcludes([...DEFAULT_IGNORES], false, "linux");

    it("reports the real spelling of the deepest existing ancestor", () => {
        expect(realRelPath(root, ".git/hooks/pre-commit")).toBe(".git/hooks/pre-commit");
        expect(realRelPath(root, "new/deep/file.txt")).toBe("new/deep/file.txt");
        if (fsIsCaseInsensitive()) {
            expect(realRelPath(root, ".GIT/HOOKS/pre-commit")).toBe(".git/hooks/pre-commit");
        }
    });

    it("flags a write into an existing protected folder under any spelling the filesystem accepts", () => {
        expect(landsInExcluded(root, ".git/hooks/pre-commit", exact)).toBe(true);
        expect(landsInExcluded(root, ".GIT/hooks/pre-commit", exact)).toBe(fsIsCaseInsensitive());
        expect(landsInExcluded(root, "src/new.txt", exact)).toBe(false);
    });

    it("fails closed when the root cannot be resolved", () => {
        expect(landsInExcluded(join(base, "no-such-root"), "file.txt", exact)).toBe(true);
    });
});

describe("applyActions refuses downloads and moves that resolve into an excluded path", () => {
    it("refuses a download-new straight into .git/hooks", async () => {
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: ".git/hooks/pre-commit", remoteId: "h1", localPath: ".git/hooks/pre-commit", size: REMOTE_PAYLOAD.length },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.applied).toBe(0);
        expect(res.failures[0].error).toContain("excluded");
        expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    });

    it("refuses a case-variant .GIT/hooks download where the filesystem aliases it", async () => {
        const caseInsensitive = fsIsCaseInsensitive();
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: ".GIT/hooks/pre-commit", remoteId: "h1", localPath: ".GIT/hooks/pre-commit", size: REMOTE_PAYLOAD.length },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        if (caseInsensitive) {
            expect(res.applied).toBe(0);
            expect(readdirSync(join(root, ".git", "hooks"))).toEqual([]);
        } else {
            // Linux: `.GIT` is a separate, ordinary folder; the real `.git` is untouched.
            expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
        }
    });

    it("refuses a move-local into .git/hooks and keeps the source", async () => {
        const actions: SyncAction[] = [{ kind: "move-local", fromPath: "tracked.txt", toPath: ".git/hooks/pre-commit", remoteId: "r1" }];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.applied).toBe(0);
        expect(res.failures[0].error).toContain("excluded");
        expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("TRACKED");
        expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    });

    it("refuses a move-local onto a LONG S spelling of .dosyaignore on every host", async () => {
        // Protected names fold case on every platform since Strix F19: the
        // filesystem under the root, not the OS, decides whether it aliases.
        const actions: SyncAction[] = [{ kind: "move-local", fromPath: "tracked.txt", toPath: ".do\u017Fyaignore", remoteId: "r1" }];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.applied).toBe(0);
        expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("TRACKED");
    });

    it("still downloads and moves ordinary paths", async () => {
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: "docs/fresh.txt", remoteId: "f1", localPath: "docs/fresh.txt", size: REMOTE_PAYLOAD.length },
            { kind: "move-local", fromPath: "tracked.txt", toPath: "sub/renamed.txt", remoteId: "r1" },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.failures).toEqual([]);
        expect(res.applied).toBe(2);
        expect(readFileSync(join(root, "docs", "fresh.txt"), "utf8")).toBe(REMOTE_PAYLOAD);
        expect(readFileSync(join(root, "sub", "renamed.txt"), "utf8")).toBe("TRACKED");
    });
});

describe("downloads stream into an exclusively created temp file", () => {
    it("never reuses an existing file at the temp name", () => {
        const final = join(root, "x.txt");
        writeFileSync(`${final}.dosya-partial`, "STALE", "utf8");
        const { fd, path } = openExclusiveTemp(final);
        closeSync(fd);
        rmSync(path, { force: true });
        expect(path).not.toBe(`${final}.dosya-partial`);
        expect(path.endsWith(".dosya-partial")).toBe(true);
        expect(readFileSync(`${final}.dosya-partial`, "utf8")).toBe("STALE");
    });

    it("never writes through a symlink planted at the temp name", async () => {
        if (process.platform === "win32") return; // symlinks need privileges there
        symlinkSync(outside, join(root, "fresh.txt.dosya-partial"));
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: "fresh.txt", remoteId: "f1", localPath: "fresh.txt", size: REMOTE_PAYLOAD.length },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.failures).toEqual([]);
        expect(readFileSync(join(root, "fresh.txt"), "utf8")).toBe(REMOTE_PAYLOAD);
        expect(readFileSync(outside, "utf8")).toBe("OUTSIDE");
    });
});
