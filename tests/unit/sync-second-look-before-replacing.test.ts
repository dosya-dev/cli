/**
 * A run plans from one look at the folder and then works through transfers
 * that can take hours. Before it puts something in a local file's place, moves
 * a local file, or deletes a server copy because the local file was gone, it
 * looks again: whatever the person saved, created or put back meanwhile wins.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { loadState } from "../../src/sync/state";
import { cycleStatus } from "../../src/sync/outcome";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
let seq = 0;
const savedXdg = process.env.XDG_CONFIG_HOME;

function makePair(over: Partial<SyncPair> = {}): SyncPair {
    return {
        id: `p_sl_${++seq}`, local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "keep-both", excludes: [], pollIntervalMs: 15000,
        ...over,
    };
}
const at = (rel: string) => join(root, rel);
const write = (rel: string, body: string) => {
    mkdirSync(join(at(rel), ".."), { recursive: true });
    writeFileSync(at(rel), body);
};
const read = (rel: string) => readFileSync(at(rel), "utf8");
const remoteText = (rel: string) => new TextDecoder().decode(api.objects.get(api.paths().get(rel)!)!);
const copies = () => readdirSync(root).filter(n => n.includes("conflicted copy")).sort();

/** One cycle; `edit` runs after the plan was made and before it is applied. */
async function cycleWithEdit(pair: SyncPair, edit: () => void) {
    let done = false;
    const res = await runCycle(client, pair, false, ev => {
        if (ev.kind === "plan" && !done) { done = true; edit(); }
    });
    expect(done).toBe(true);
    return res;
}

/** One cycle; `edit` runs when the first download body is asked for. */
async function cycleWithEditDuringDownload(pair: SyncPair, edit: () => void) {
    const inner = globalThis.fetch;
    let done = false;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/r2get/") && !done) { done = true; edit(); }
        return inner(input as RequestInfo, init);
    }) as typeof fetch;
    try {
        const res = await runCycle(client, pair, false);
        expect(done).toBe(true);
        return res;
    } finally {
        globalThis.fetch = inner;
    }
}

/** keep.txt and doc.txt in sync on both sides; returns doc.txt's server id. */
async function synced(pair: SyncPair): Promise<string> {
    write("keep.txt", "stays");
    write("doc.txt", "v1");
    const first = await runCycle(client, pair, false);
    expect(first.failures).toEqual([]);
    return api.paths().get("doc.txt")!;
}

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-sl-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-sl-src-"));
    api = startFakeSyncApi();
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

describe("keep both: the file is saved again while the server's version downloads", () => {
    it("keeps the second save as well, next to the first", async () => {
        const pair = makePair();
        const id = await synced(pair);
        write("doc.txt", "my first edit");
        api.updateRemoteFile(id, "the server's edit");

        const res = await cycleWithEditDuringDownload(pair, () => write("doc.txt", "my second edit, saved from the open editor"));

        expect(res.failures).toEqual([]);
        expect(read("doc.txt")).toBe("the server's edit");
        expect(copies().map(read).sort()).toEqual(["my first edit", "my second edit, saved from the open editor"]);
        expect(res.conflicts).toBe(2);

        const second = await runCycle(client, pair, false);
        expect(second.failures).toEqual([]);
        expect(copies().map(remoteText).sort()).toEqual(["my first edit", "my second edit, saved from the open editor"]);
        expect(remoteText("doc.txt")).toBe("the server's edit");
        expect((await runCycle(client, pair, false)).plan).toEqual([]);
    });

    it("an undisturbed conflict still makes exactly one copy", async () => {
        const pair = makePair();
        const id = await synced(pair);
        write("doc.txt", "my edit");
        api.updateRemoteFile(id, "the server's edit");
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(res.conflicts).toBe(1);
        expect(read("doc.txt")).toBe("the server's edit");
        expect(copies().map(read)).toEqual(["my edit"]);
    });

    it("leaves a folder that appeared at the path alone", async () => {
        const pair = makePair();
        const id = await synced(pair);
        write("doc.txt", "my edit");
        api.updateRemoteFile(id, "the server's edit");
        const res = await cycleWithEditDuringDownload(pair, () => write("doc.txt/inside.txt", "a folder now"));
        expect(res.failures.length).toBe(1);
        expect(read("doc.txt/inside.txt")).toBe("a folder now");
        expect(copies().map(read)).toEqual(["my edit"]);
    });

    it("leaves a folder that took the file's place before the pull alone", async () => {
        const pair = makePair();
        const id = await synced(pair);
        write("doc.txt", "my edit");
        api.updateRemoteFile(id, "the server's edit");
        const res = await cycleWithEdit(pair, () => { rmSync(at("doc.txt")); write("doc.txt/inside.txt", "a folder now"); });
        expect(res.failures.length).toBe(1);
        expect(read("doc.txt/inside.txt")).toBe("a folder now");
        expect(copies()).toEqual([]);
    });
});

describe("keep both: the file was renamed on the server and edited on both sides", () => {
    async function renamedAndEdited(pair: SyncPair): Promise<string> {
        const id = await synced(pair);
        write("doc.txt", "my edit");
        api.updateRemoteFile(id, "the server's edit");
        api.moveRemoteFile(id, "final.txt");
        return id;
    }

    it("pulls it to the new name and keeps the edit, when the new name is free", async () => {
        const pair = makePair();
        await renamedAndEdited(pair);
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(read("final.txt")).toBe("the server's edit");
        expect(read("doc (conflicted copy).txt")).toBe("my edit");
        expect(existsSync(at("doc.txt"))).toBe(false);
    });

    it("a file created at the new name before the pull is not replaced, and the edit stays where it is", async () => {
        const pair = makePair();
        await renamedAndEdited(pair);
        const res = await cycleWithEdit(pair, () => write("final.txt", "something else entirely"));
        expect(read("final.txt")).toBe("something else entirely");
        expect(read("doc.txt")).toBe("my edit");
        expect(copies()).toEqual([]);
        expect(res.failures.length).toBe(1);
        expect(res.failures[0].error).toContain("final.txt");

        // Stable: the next runs change neither of the two files.
        for (let i = 0; i < 2; i++) {
            await runCycle(client, pair, false);
            expect(read("final.txt")).toBe("something else entirely");
            expect(read("doc.txt")).toBe("my edit");
        }
    });

    it("a file created at the new name during the pull is not replaced", async () => {
        const pair = makePair();
        await renamedAndEdited(pair);
        const res = await cycleWithEditDuringDownload(pair, () => write("final.txt", "something else entirely"));
        expect(read("final.txt")).toBe("something else entirely");
        expect(copies().map(read)).toEqual(["my edit"]);
        expect(res.failures.length).toBe(1);
    });

    it("a rename that only changes upper and lower case still goes through", async () => {
        const pair = makePair();
        const id = await synced(pair);
        write("doc.txt", "my edit");
        api.updateRemoteFile(id, "the server's edit");
        api.moveRemoteFile(id, "Doc.txt");
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(readdirSync(root)).toContain("Doc.txt");
        expect(read("Doc.txt")).toBe("the server's edit");
        expect(copies().map(read)).toEqual(["my edit"]);
    });
});

describe("a plain update", () => {
    it("does not replace a link that took the file's place during the download", async () => {
        const pair = makePair();
        const id = await synced(pair);
        api.updateRemoteFile(id, "the server's edit");
        const elsewhere = join(cfg, "elsewhere.txt");
        writeFileSync(elsewhere, "not part of the sync");
        const res = await cycleWithEditDuringDownload(pair, () => { rmSync(at("doc.txt")); symlinkSync(elsewhere, at("doc.txt")); });
        expect(res.failures.length).toBe(1);
        expect(lstatSync(at("doc.txt")).isSymbolicLink()).toBe(true);
        expect(readFileSync(elsewhere, "utf8")).toBe("not part of the sync");
        expect(readdirSync(root).some(n => n.includes(".dosya-"))).toBe(false);
    });
});

describe("a rename from the server", () => {
    it("does not move a folder that took the file's place", async () => {
        const pair = makePair();
        const id = await synced(pair);
        api.moveRemoteFile(id, "final.txt");
        const res = await cycleWithEdit(pair, () => { rmSync(at("doc.txt")); write("doc.txt/inside.txt", "a folder now"); });
        expect(read("doc.txt/inside.txt")).toBe("a folder now");
        expect(existsSync(at("final.txt"))).toBe(false);
        expect(res.failures.length).toBe(1);

        // The next run brings the renamed file and uploads the folder.
        const second = await runCycle(client, pair, false);
        expect(second.failures).toEqual([]);
        expect(read("final.txt")).toBe("v1");
        expect(remoteText("doc.txt/inside.txt")).toBe("a folder now");
    });

    it("moves a file that was edited meanwhile, and the next run uploads the edit", async () => {
        const pair = makePair();
        const id = await synced(pair);
        api.moveRemoteFile(id, "final.txt");
        const res = await cycleWithEdit(pair, () => write("doc.txt", "edited during the run"));
        expect(res.failures).toEqual([]);
        expect(read("final.txt")).toBe("edited during the run");
        await runCycle(client, pair, false);
        expect(remoteText("final.txt")).toBe("edited during the run");
    });
});

describe("a server copy that is about to be deleted because the local file was gone", () => {
    it("stays when the file is back, and the next run uploads a new version of it", async () => {
        const pair = makePair();
        const id = await synced(pair);
        rmSync(at("doc.txt"));
        const res = await cycleWithEdit(pair, () => write("doc.txt", "saved again, longer"));
        expect(res.plan.map(a => a.kind)).toEqual(["delete-remote"]);
        expect(api.files.has(id)).toBe(true);
        expect(res.failures.length).toBe(1);
        expect(res.failures[0].path).toBe("doc.txt");
        expect(cycleStatus(res)).toBe("partial");
        expect(loadState(pair.id).files[id]).toBeDefined();

        const second = await runCycle(client, pair, false);
        expect(second.failures).toEqual([]);
        expect(second.plan.map(a => a.kind)).toEqual(["upload-update"]);
        expect(remoteText("doc.txt")).toBe("saved again, longer");
        expect(api.paths().get("doc.txt")).toBe(id);
    });

    it("stays when the very same file was moved away and back", async () => {
        const pair = makePair();
        const id = await synced(pair);
        const parked = join(cfg, "parked.txt");
        renameSync(at("doc.txt"), parked);
        await cycleWithEdit(pair, () => renameSync(parked, at("doc.txt")));
        expect(api.files.has(id)).toBe(true);
        const second = await runCycle(client, pair, false);
        expect(second.plan).toEqual([]);
        expect(second.failures).toEqual([]);
    });

    it("goes when the file is really gone", async () => {
        const pair = makePair();
        const id = await synced(pair);
        rmSync(at("doc.txt"));
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(res.applied).toBe(1);
        expect(api.files.has(id)).toBe(false);
    });

    it("goes when a folder is at the path now", async () => {
        const pair = makePair();
        const id = await synced(pair);
        rmSync(at("doc.txt"));
        write("doc.txt/inside.txt", "a folder now");
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect(api.files.has(id)).toBe(false);
        expect(remoteText("doc.txt/inside.txt")).toBe("a folder now");
    });

    it("goes when the file was only renamed to other upper and lower case", async () => {
        const pair = makePair();
        await synced(pair);
        renameSync(at("doc.txt"), at("DOC.txt"));
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect([...api.paths().keys()].sort()).toEqual(["DOC.txt", "keep.txt"]);
        expect((await runCycle(client, pair, false)).plan).toEqual([]);
        expect(read("DOC.txt")).toBe("v1");
    });

    it("goes when only a folder above it was renamed to other upper and lower case", async () => {
        const pair = makePair();
        write("notes/a.txt", "a");
        await synced(pair);
        renameSync(at("notes"), at("Notes"));
        const res = await runCycle(client, pair, false);
        expect(res.failures).toEqual([]);
        expect([...api.paths().keys()].sort()).toEqual(["Notes/a.txt", "doc.txt", "keep.txt"]);
    });
});
