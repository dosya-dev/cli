/**
 * What `sync watch` does with a path the server refused once: it leaves that
 * path alone, forgets nothing about it, asks again after a while, and the
 * other files go on. Whatever the file is called.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle, type CycleResult } from "../../src/sync/engine";
import { recordPermanentFailures, suppressPermanentFailures } from "../../src/sync/permanent";
import { loadState, saveState } from "../../src/sync/state";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncPair } from "../../src/sync/types";

let api: FakeSyncApi;
let root: string;
let cfg: string;
let client: DosyaClient;
/** Ids whose DELETE is answered with a 403, and every DELETE that arrived. */
let locked: Set<string>;
let deletes: string[];
const savedXdg = process.env.XDG_CONFIG_HOME;

const pair = (): SyncPair => ({
    id: "pr", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
    syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
});
/** One cycle as `sync watch` runs it. */
const watch = (): Promise<CycleResult> => runCycle(client, pair(), false);
const write = (name: string, body = name) => writeFileSync(join(root, name), body);
const idOf = (name: string) => api.paths().get(name)!;

beforeEach(() => {
    cfg = mkdtempSync(join(tmpdir(), "dosya-ref-cfg-"));
    process.env.XDG_CONFIG_HOME = cfg;
    root = mkdtempSync(join(tmpdir(), "dosya-ref-src-"));
    api = startFakeSyncApi({ hashes: true });
    api.install();
    locked = new Set();
    deletes = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
        const method = init?.method ?? input?.method ?? "GET";
        const id = /\/api\/files\/([^/?]+)/.exec(String(input?.url ?? input))?.[1];
        if (method === "DELETE" && id) {
            deletes.push(id);
            if (locked.has(id)) return Response.json({ ok: false, error: "You don't have permission to delete this file" }, { status: 403 });
        }
        return inner(input, init);
    }) as typeof fetch;
    client = new DosyaClient(api.base, "dos_test");
});
afterEach(() => {
    api.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("names every JavaScript object knows", () => {
    const NAMES = ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"];

    it("such files are uploaded like any other", async () => {
        for (const name of NAMES) write(name);
        expect((await watch()).failures).toEqual([]);
        expect([...api.paths().keys()].sort()).toEqual([...NAMES].sort());
        expect((await watch()).plan).toEqual([]);
    });

    it("a refusal of one is recorded, kept across runs, and not asked again", () => {
        const refused = NAMES.map(relPath => ({ relPath, action: "upload-new", message: "no" }));
        const local = new Map(NAMES.map(n => [n, { size: 1, mtimeMs: 5, isDir: false as const }]));
        const permanentFailures = recordPermanentFailures({}, refused, local, 1000);
        expect(Object.keys(permanentFailures).sort()).toEqual([...NAMES].sort());

        saveState({ pairId: "odd", lastFullSyncAt: 1, files: {}, folders: {}, permanentFailures });
        const actions = NAMES.map(n => ({ kind: "upload-new" as const, relPath: n, localPath: n, folderId: null }));
        const gate = suppressPermanentFailures(actions as any, loadState("odd").permanentFailures, local, false, 1001);
        expect(gate.actions).toEqual([]);
        expect(gate.suppressed.sort()).toEqual([...NAMES].sort());
        expect(Object.keys(gate.permanent).sort()).toEqual([...NAMES].sort());
    });
});

describe("a deletion the server refuses", () => {
    it("does not bring the file back, in no later cycle", async () => {
        for (const n of ["a.txt", "b.txt", "c.txt"]) write(n);
        await watch();
        const a = idOf("a.txt");
        locked.add(a);
        rmSync(join(root, "a.txt"));

        expect((await watch()).failures).toHaveLength(1);
        for (let i = 0; i < 3; i++) {
            const res = await watch();
            expect(res.failures).toEqual([]);
            expect(res.plan).toEqual([]);
            expect(existsSync(join(root, "a.txt"))).toBe(false);
            expect(loadState("pr").files[a]?.localPath).toBe("a.txt");
        }
        expect(deletes).toEqual([a]);
    });

    it("is asked for again after six hours, and then goes through", async () => {
        for (const n of ["a.txt", "b.txt", "c.txt"]) write(n);
        await watch();
        const a = idOf("a.txt");
        locked.add(a);
        rmSync(join(root, "a.txt"));
        await watch();
        locked.clear();
        const state = loadState("pr");
        state.permanentFailures["a.txt"].failedAt -= 6 * 3600 - 60;
        saveState(state);
        await watch();
        expect(deletes).toEqual([a]);
        state.permanentFailures["a.txt"].failedAt -= 120;
        saveState(state);
        expect((await watch()).applied).toBe(1);
        expect(deletes).toEqual([a, a]);
        expect(loadState("pr").permanentFailures).toEqual({});
        expect(loadState("pr").files[a]).toBeUndefined();
    });

    it("does not count again when the next deletions are weighed", async () => {
        const names = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
        for (const n of names) write(n);
        await watch();
        for (const n of names.slice(0, 6)) { locked.add(idOf(n)); rmSync(join(root, n)); }
        expect((await watch()).heldBack.count).toBe(0);
        rmSync(join(root, "f6.txt"));
        const res = await watch();
        expect(res.heldBack.count).toBe(0);
        expect(api.paths().has("f6.txt")).toBe(false);
    });

    it("still holds back a deletion of everything else", async () => {
        const names = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
        for (const n of names) write(n);
        await watch();
        locked.add(idOf("f0.txt"));
        rmSync(join(root, "f0.txt"));
        await watch();
        for (const n of names.slice(1)) rmSync(join(root, n));
        const res = await watch();
        expect(res.heldBack.reason).toBe("mass-delete");
        expect(api.paths().size).toBe(12);
        for (const n of names) expect(existsSync(join(root, n))).toBe(false);
    });
});
