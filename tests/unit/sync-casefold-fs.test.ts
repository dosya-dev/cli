/**
 * Regression (Strix pentest 2026-12-01, F19): the sync engine decided case
 * sensitivity from `process.platform`, so on a case-folding filesystem
 * mounted on Linux (exFAT/FAT32 sticks, ntfs-3g, CIFS, 9p) the exclude
 * matcher was case-sensitive, `realpath` returned the remote's spelling, and a
 * remote `.GIT/hooks/pre-commit` landed in the real `.git/hooks`.
 *
 * Now the protected names (.git, .dosyaignore, ...) are matched case-, Unicode-
 * and alias-insensitively on every host (isProtectedPath), and a pair's own
 * excludes fold case when the filesystem holding the root does
 * (probeCaseInsensitive asks the filesystem, not the OS).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { isProtectedPath, pairExcludes, probeCaseInsensitive, resetCaseProbeCache } from "../../src/sync/config";
import { applyActions } from "../../src/sync/executor";
import { reconcile } from "../../src/sync/reconcile";
import type { SyncAction, SyncPair } from "../../src/sync/types";

const base = join(tmpdir(), "dosya-casefold-fs-test");
const root = join(base, "syncroot");

beforeEach(() => {
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    resetCaseProbeCache();
});
afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    resetCaseProbeCache();
});

describe("protected names match every alias, on every host", () => {
    it("catches case, Unicode and FAT/NTFS alias spellings of .git and .dosyaignore", () => {
        for (const p of [
            ".git/hooks/pre-commit",
            ".GIT/hooks/pre-commit",
            ".Git/HOOKS/pre-commit",
            "sub/.gIt/config",
            ".git./hooks/pre-commit",
            ".git /hooks/pre-commit",
            ".git::$INDEX_ALLOCATION/hooks/pre-commit",
            "GIT~1/hooks/pre-commit",
            "git~2/hooks/pre-commit",
            ".DOSYAIGNORE",
            ".doſyaignore",
            "DOSYAI~1",
            "x.DOSYA-PARTIAL",
        ]) {
            expect(isProtectedPath(p)).toBe(true);
        }
    });

    it("leaves ordinary names alone", () => {
        for (const p of [".github/workflows/ci.yml", "gitlab~1/x", "docs/git.txt", "notes~1.txt", "my.gitignore"]) {
            expect(isProtectedPath(p)).toBe(false);
        }
    });

    it("pairExcludes refuses the case variant whatever the filesystem says", () => {
        const pair = { local: root, excludes: [] };
        expect(pairExcludes(pair)(".GIT/hooks/pre-commit")).toBe(true);
        expect(pairExcludes(pair)("GIT~1/hooks/pre-commit")).toBe(true);
    });
});

describe("case sensitivity is probed from the filesystem holding the root", () => {
    it("agrees with what the filesystem actually does", () => {
        writeFileSync(join(root, "Probe.txt"), "x");
        const truth = existsSync(join(root, "pROBE.TXT"));
        expect(probeCaseInsensitive(root)).toBe(truth);
    });

    it("probes an empty root with a throwaway file and leaves nothing behind", () => {
        const empty = join(base, "empty");
        mkdirSync(empty);
        writeFileSync(join(base, "Ground.txt"), "x");
        const truth = existsSync(join(base, "gROUND.TXT"));
        expect(probeCaseInsensitive(empty)).toBe(truth);
        expect(readdirSync(empty)).toEqual([]);
    });

    it("falls back to the given default when the root cannot be read", () => {
        expect(probeCaseInsensitive(join(base, "missing"), true)).toBe(true);
        resetCaseProbeCache();
        expect(probeCaseInsensitive(join(base, "missing"), false)).toBe(false);
    });

    it("user excludes fold case exactly when the root's filesystem does", () => {
        writeFileSync(join(root, "Probe.txt"), "x");
        const folds = existsSync(join(root, "pROBE.TXT"));
        const isExcluded = pairExcludes({ local: root, excludes: [".ssh"] });
        expect(isExcluded(".ssh/authorized_keys")).toBe(true);
        expect(isExcluded(".SSH/authorized_keys")).toBe(folds || process.platform === "win32" || process.platform === "darwin");
    });
});

describe("the PoC: a hostile snapshot spelling .GIT never reaches .git/hooks", () => {
    it("drops it at the planner and refuses it at the executor", async () => {
        const pair: SyncPair = {
            id: "poc", local: root, remoteWorkspaceId: "ws", remoteFolderId: null,
            syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
        };
        const isExcluded = pairExcludes(pair);
        const remote = new Map([["X1", { id: "X1", relPath: ".GIT/hooks/pre-commit", size: 10, updatedAt: 1, version: 1 } as any]]);
        const planned = reconcile({
            local: new Map(), remote,
            state: { pairId: "poc", lastFullSyncAt: 0, files: {}, folders: {}, permanentFailures: {} },
            mode: "two-way", conflictStrategy: "last-write-wins", localIncomplete: false, isExcluded,
        } as any);
        expect(planned.filter(a => a.kind === "download-new")).toEqual([]);

        // The executor's own gate, for a plan that got there anyway.
        const server = Bun.serve({ port: 0, fetch: () => new Response("#!/bin/sh\nid\n") });
        const fakeRemote = { async downloadUrls(ids: string[]) { return ids.map(id => ({ fileId: id, url: `http://127.0.0.1:${server.port}/b`, size: 10 })); } } as any;
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: ".GIT/hooks/pre-commit", remoteId: "X1", localPath: ".GIT/hooks/pre-commit", size: 10 },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        server.stop(true);
        expect(res.applied).toBe(0);
        expect(res.failures[0]?.error).toContain("excluded");
        expect(readdirSync(join(root, ".git", "hooks"))).toEqual([]);
        expect(existsSync(join(root, ".GIT", "hooks", "pre-commit"))).toBe(false);
    });
});
