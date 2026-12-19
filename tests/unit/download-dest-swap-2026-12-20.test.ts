/**
 * Bounty report 2026-12-20: every download sink checked its destination
 * folder before the fetch and then wrote the temp file and renamed it by
 * path. A local peer that swapped an already-checked folder for a symlink to
 * somewhere outside the root during the fetch got a file outside the root
 * overwritten with remote content (sync download-new / download-update, the
 * keep-both conflict pull, and `download --recursive --force`).
 *
 * Each test swaps the folder from inside the content server's handler, i.e.
 * after the sink's checks ran and before the body is written, and asserts the
 * outside file is untouched and the file is reported as a per-file failure.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, renameSync, mkdtempSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { applyActions } from "../../src/sync/executor";
import { pinDestination, checkPinnedDestination, renameWithinPinned, DestinationChangedError } from "../../src/sync/pinned-dest";
import type { SyncAction, SyncPair } from "../../src/sync/types";
import { runCli } from "../helpers";

const POSIX = process.platform !== "win32"; // symlinks need privileges on Windows
const REMOTE = "REMOTE-CONTENT";

let base: string;
let root: string;
let outside: string;
let victim: string;

/** Move root/sub aside and put a symlink to `outside` in its place. */
function swapSubForLink(): void {
    renameSync(join(root, "sub"), join(root, "sub-moved"));
    symlinkSync(outside, join(root, "sub"));
}

beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dosya-dest-swap-"));
    root = join(base, "root");
    outside = join(base, "outside");
    victim = join(outside, "victim.txt");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(victim, "ORIGINAL");
});

afterEach(() => {
    rmSync(base, { recursive: true, force: true });
});

describe("pinned destination helpers", () => {
    it("refuses once the pinned folder is swapped for a symlink", () => {
        if (!POSIX) return;
        const pin = pinDestination(root, join(root, "sub", "victim.txt"));
        expect(() => checkPinnedDestination(pin)).not.toThrow();
        swapSubForLink();
        expect(() => checkPinnedDestination(pin)).toThrow(DestinationChangedError);
    });

    it("refuses once the pinned folder is replaced by another real folder", () => {
        const pin = pinDestination(root, join(root, "sub", "victim.txt"));
        renameSync(join(root, "sub"), join(root, "sub-moved"));
        mkdirSync(join(root, "sub"));
        expect(() => checkPinnedDestination(pin)).toThrow(DestinationChangedError);
    });

    it("creates missing folders without following a symlink", () => {
        if (!POSIX) return;
        symlinkSync(outside, join(root, "link"));
        expect(() => pinDestination(root, join(root, "link", "deep", "x.txt"))).toThrow(DestinationChangedError);
        expect(existsSync(join(outside, "deep"))).toBe(false);
    });

    it("renames only after the re-check passes", () => {
        if (!POSIX) return;
        const pin = pinDestination(root, join(root, "sub", "victim.txt"));
        const tmp = join(pin.dir, "victim.txt.dosya-partial");
        writeFileSync(tmp, REMOTE);
        swapSubForLink();
        expect(() => renameWithinPinned(pin, tmp)).toThrow(DestinationChangedError);
        expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    });

    it("works for a root-level file and a symlinked root", () => {
        if (!POSIX) return;
        const alias = join(base, "root-alias");
        symlinkSync(root, alias);
        const pin = pinDestination(alias, join(alias, "top.txt"));
        const tmp = join(pin.dir, "top.txt.dosya-partial");
        writeFileSync(tmp, REMOTE);
        renameWithinPinned(pin, tmp);
        expect(readFileSync(join(root, "top.txt"), "utf8")).toBe(REMOTE);
    });
});

describe("sync executor: a folder swapped during the fetch", () => {
    let server: ReturnType<typeof Bun.serve>;
    let fakeRemote: any;
    let pair: SyncPair;
    let swapped: boolean;

    beforeEach(() => {
        swapped = false;
        server = Bun.serve({
            port: 0,
            fetch: () => {
                if (!swapped) { swapped = true; swapSubForLink(); }
                return new Response(REMOTE);
            },
        });
        const url = `http://127.0.0.1:${server.port}/blob`;
        fakeRemote = { async downloadUrls(ids: string[]) { return ids.map(id => ({ fileId: id, url, size: REMOTE.length })); } };
        pair = {
            id: "t", local: root, remoteWorkspaceId: "ws", remoteFolderId: null,
            syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
        };
    });

    afterEach(() => server.stop(true));

    function assertUntouched(res: { applied: number; failures: { error: string }[] }) {
        expect(swapped).toBe(true);
        expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
        expect(readdirSync(outside)).toEqual(["victim.txt"]); // no temp file left behind there either
        expect(res.applied).toBe(0);
        expect(res.failures.length).toBe(1);
        expect(res.failures[0].error).toContain("refused to write");
    }

    it("download-new does not write through the swapped folder", async () => {
        if (!POSIX) return;
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: "sub/victim.txt", remoteId: "f1", localPath: "sub/victim.txt", size: REMOTE.length },
        ];
        assertUntouched(await applyActions(fakeRemote, pair, actions, [], undefined));
    });

    it("download-update does not write through the swapped folder", async () => {
        if (!POSIX) return;
        writeFileSync(join(root, "sub", "victim.txt"), "LOCAL");
        const actions: SyncAction[] = [
            { kind: "download-update", relPath: "sub/victim.txt", remoteId: "f1", localPath: "sub/victim.txt", size: REMOTE.length },
        ];
        assertUntouched(await applyActions(fakeRemote, pair, actions, [], undefined));
        expect(readFileSync(join(root, "sub-moved", "victim.txt"), "utf8")).toBe("LOCAL");
    });

    it("the conflict pull does not write through the swapped folder", async () => {
        if (!POSIX) return;
        writeFileSync(join(root, "sub", "victim.txt"), "LOCAL");
        const actions: SyncAction[] = [
            { kind: "conflict", relPath: "sub/victim.txt", remoteId: "f1", localMtimeMs: 1, remoteUpdatedAt: 2, remoteSize: REMOTE.length },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        assertUntouched(res);
    });

    it("still downloads normally when nothing is swapped", async () => {
        swapped = true; // the handler leaves the folder alone
        const actions: SyncAction[] = [
            { kind: "download-new", relPath: "sub/new/fresh.txt", remoteId: "f1", localPath: "sub/new/fresh.txt", size: REMOTE.length },
        ];
        const res = await applyActions(fakeRemote, pair, actions, [], undefined);
        expect(res.failures).toEqual([]);
        expect(res.applied).toBe(1);
        expect(readFileSync(join(root, "sub", "new", "fresh.txt"), "utf8")).toBe(REMOTE);
    });
});

describe("download --recursive: a folder swapped during the fetch", () => {
    let server: ReturnType<typeof Bun.serve>;
    let swapNext = false;

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                const origin = `http://localhost:${server.port}`;
                if (url.pathname === "/api/sync/snapshot") {
                    return Response.json({
                        ok: true,
                        files: [{ id: "file_v", name: "victim.txt", size_bytes: REMOTE.length, mime_type: null, folder_id: "fld_sub", updated_at: 1, current_version: 1 }],
                        folders: [{ id: "fld_sub", name: "sub", parent_id: "fld_r" }],
                        nextCursor: null, hasMore: false,
                    });
                }
                if (url.pathname === "/api/sync/download-manifest") {
                    return Response.json({ ok: true, downloads: [{ fileId: "file_v", url: `${origin}/content/v`, name: "victim.txt", size: REMOTE.length }] });
                }
                if (url.pathname === "/content/v") {
                    if (swapNext) { swapNext = false; swapSubForLink(); }
                    return new Response(REMOTE);
                }
                if (url.pathname === "/api/folders/fld_r") return Response.json({ ok: true, folder: { id: "fld_r", name: "r", workspace_id: "ws_t", parent_id: null } });
                return new Response("not found", { status: 404 });
            },
        });
    });

    afterAll(() => server.stop(true));

    function run() {
        return runCli(
            ["download", "--recursive", "fld_r", "-o", root, "--force", "--json"],
            { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test", XDG_CONFIG_HOME: base },
        );
    }

    it("refuses the file and leaves the outside file alone, even with --force", async () => {
        if (!POSIX) return;
        swapNext = true;
        const { stdout, exitCode } = await run();
        const out = JSON.parse(stdout);
        expect(swapNext).toBe(false);
        expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
        expect(readdirSync(outside)).toEqual(["victim.txt"]);
        expect(out.downloaded).toBe(0);
        expect(out.failures).toHaveLength(1);
        expect(out.failures[0].error).toContain("refused to write");
        expect(exitCode).not.toBe(0);
    }, 30_000);

    it("downloads into the folder when nothing is swapped", async () => {
        swapNext = false;
        const { stdout, exitCode } = await run();
        const out = JSON.parse(stdout);
        expect(out).toMatchObject({ ok: true, downloaded: 1 });
        expect(readFileSync(join(root, "sub", "victim.txt"), "utf8")).toBe(REMOTE);
        expect(exitCode).toBe(0);
    }, 30_000);
});
