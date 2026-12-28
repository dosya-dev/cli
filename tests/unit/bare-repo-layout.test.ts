/**
 * Bounty report 2026-12-28: a folder laid out as a bare Git repository (HEAD +
 * objects/ + refs/, no .git folder) was downloaded and synced without a
 * warning, and its config can run a command through core.fsmonitor the next
 * time the user runs Git inside it, or merely enters it with an Oh My Zsh
 * prompt. The guard now judges the combination against the disk, so the parts
 * can arrive in different runs or any order: the completing write is refused.
 */
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { bareRepoMarkers } from "../../src/sync/sensitive-path";
import { bareRepoWriteReason, sensitiveSyncPathReason } from "../../src/sync/sensitive-sync";

describe("bareRepoMarkers", () => {
    it("names the markers a path puts in place, with the folder each one marks", () => {
        expect(bareRepoMarkers("designs/HEAD")).toEqual([{ folder: "designs", marker: "HEAD" }]);
        expect(bareRepoMarkers("designs/objects/aa/b")).toEqual([{ folder: "designs", marker: "objects" }]);
        expect(bareRepoMarkers("designs/refs/heads/main")).toEqual([{ folder: "designs", marker: "refs" }]);
        expect(bareRepoMarkers("HEAD")).toEqual([{ folder: "", marker: "HEAD" }]);
        expect(bareRepoMarkers("notes/readme.txt")).toEqual([]);
    });
    it("counts a folder being created, but never a HEAD folder or an objects file", () => {
        expect(bareRepoMarkers("designs/refs", { directory: true })).toEqual([{ folder: "designs", marker: "refs" }]);
        expect(bareRepoMarkers("designs/HEAD", { directory: true })).toEqual([]);
        expect(bareRepoMarkers("designs/objects")).toEqual([]);
    });
    it("folds case like the rest of the guard", () => {
        expect(bareRepoMarkers("x/head")).toEqual([{ folder: "x", marker: "HEAD" }]);
        expect(bareRepoMarkers("x/Objects/y")).toEqual([{ folder: "x", marker: "objects" }]);
        expect(bareRepoMarkers("x/REFS/y")).toEqual([{ folder: "x", marker: "refs" }]);
    });
    it("marks every folder on the way: refs inside objects counts for both", () => {
        expect(bareRepoMarkers("a/refs/objects/z")).toEqual([
            { folder: "a", marker: "refs" },
            { folder: "a/refs", marker: "objects" },
        ]);
    });
});

describe("bareRepoWriteReason judges the write against the disk", () => {
    let root: string;
    beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "dosya-bare-"))); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it("refuses the completing marker, in any order and any case", () => {
        mkdirSync(join(root, "designs", "objects", "aa"), { recursive: true });
        mkdirSync(join(root, "designs", "refs", "heads"), { recursive: true });
        expect(bareRepoWriteReason(root, "designs/notes.txt")).toBeNull();
        expect(bareRepoWriteReason(root, "designs/config")).toBeNull();
        expect(String(bareRepoWriteReason(root, "designs/HEAD"))).toContain("bare layout");
        expect(String(bareRepoWriteReason(root, "designs/head"))).toContain("bare layout");
    });

    it("lets no server write into a folder that is a bare layout on disk", () => {
        mkdirSync(join(root, "repo", "objects"), { recursive: true });
        mkdirSync(join(root, "repo", "refs"), { recursive: true }); // empty refs/ still counts
        writeFileSync(join(root, "repo", "HEAD"), "ref: refs/heads/main\n");
        expect(String(bareRepoWriteReason(root, "repo/config"))).toContain("bare layout");
        expect(String(bareRepoWriteReason(root, "repo/objects/ab/cd"))).toContain("bare layout");
        expect(bareRepoWriteReason(root, "other/notes.txt")).toBeNull();
        // The executor's own seam sees it too.
        expect(String(sensitiveSyncPathReason(root, "repo/config"))).toContain("bare layout");
    });

    it("a file under refs can be the completing write", () => {
        mkdirSync(join(root, "repo", "objects"), { recursive: true });
        writeFileSync(join(root, "repo", "HEAD"), "x");
        expect(String(bareRepoWriteReason(root, "repo/refs/heads/main"))).toContain("bare layout");
    });

    it("the root itself can be the repository", () => {
        mkdirSync(join(root, "objects"), { recursive: true });
        mkdirSync(join(root, "refs"), { recursive: true });
        writeFileSync(join(root, "HEAD"), "x");
        expect(String(bareRepoWriteReason(root, "config"))).toContain("bare layout");
        expect(String(sensitiveSyncPathReason(root, "anything.txt"))).toContain("bare layout");
    });

    it("two markers alone, or a HEAD that is a folder, complete nothing", () => {
        mkdirSync(join(root, "a", "objects"), { recursive: true });
        mkdirSync(join(root, "a", "refs"), { recursive: true });
        expect(bareRepoWriteReason(root, "a/notes.txt")).toBeNull();
        mkdirSync(join(root, "b", "HEAD"), { recursive: true });
        mkdirSync(join(root, "b", "objects"), { recursive: true });
        mkdirSync(join(root, "b", "refs"), { recursive: true });
        expect(bareRepoWriteReason(root, "b/config")).toBeNull();
    });

    it("a normal repository is untouched by this rule: .git has its own", () => {
        mkdirSync(join(root, "work", ".git", "objects"), { recursive: true });
        mkdirSync(join(root, "work", ".git", "refs"), { recursive: true });
        writeFileSync(join(root, "work", ".git", "HEAD"), "x");
        expect(bareRepoWriteReason(root, "work/readme.md")).toBeNull();
        expect(String(sensitiveSyncPathReason(root, "work/.git/config"))).toContain(".git");
    });
});
