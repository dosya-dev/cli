/**
 * A sync pair's id names its state files (state/<id>.json, <id>.damaged). The
 * CLI only ever makes ids of 12 lowercase hex characters, so an id of any
 * other shape was put into the config by something else, and as a file name it
 * could point anywhere: resetting or removing such a pair deleted that file,
 * and a run overwrote it. The config is refused then, by name, and nothing in
 * it is changed.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { pairId } from "../../src/sync/config";
import { loadState, removeState, saveState } from "../../src/sync/state";
import type { SyncPair } from "../../src/sync/types";

// Each case starts the real CLI, some several times; on a loaded machine that
// alone can pass the 5 s default.
setDefaultTimeout(60_000);

let xdg: string;
let folder: string;
const savedXdg = process.env.XDG_CONFIG_HOME;
const syncDir = () => join(xdg, "dosya", "sync");
const configFile = () => join(syncDir(), "config.json");

function makePair(id: unknown): SyncPair {
    return {
        id, local: folder, remoteWorkspaceId: "ws_1", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
    } as SyncPair;
}
function store(text: string): void {
    mkdirSync(syncDir(), { recursive: true });
    writeFileSync(configFile(), text);
}
const sync = (...args: string[]) =>
    runCli(["sync", ...args], { XDG_CONFIG_HOME: xdg, DOSYA_API_BASE: "http://127.0.0.1:1", DOSYA_API_KEY: "dos_test" });

beforeEach(() => {
    xdg = mkdtempSync(join(tmpdir(), "dosya-pid-cfg-"));
    folder = mkdtempSync(join(tmpdir(), "dosya-pid-src-"));
    process.env.XDG_CONFIG_HOME = xdg;
});
afterEach(() => {
    rmSync(xdg, { recursive: true, force: true });
    rmSync(folder, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe("a pair id that is not one the CLI made", () => {
    it("never reaches a file outside the state folder", async () => {
        // state/../../../victim.json is <xdg>/victim.json
        const victim = join(xdg, "victim.json");
        writeFileSync(victim, "someone's file, not even JSON");
        const evil = "../../../victim";
        const good = pairId(folder, "ws_1:");
        store(JSON.stringify({ pairs: [makePair(good), makePair(evil)] }));
        const before = readFileSync(configFile(), "utf8");

        for (const args of [["reset", evil], ["remove", evil, "--force"], ["run"], ["run", evil], ["status"], ["list"], ["watch"], ["allow-sensitive", good], ["remove", good, "--force"]]) {
            const r = await sync(...args);
            expect(`${args.join(" ")}: ${r.exitCode}`).toBe(`${args.join(" ")}: 2`);
            expect(r.stderr).toContain(JSON.stringify(evil));
            expect(readFileSync(victim, "utf8")).toBe("someone's file, not even JSON");
        }
        // The good pair is still in the file, exactly as it was.
        expect(readFileSync(configFile(), "utf8")).toBe(before);
        expect(readdirSync(xdg).sort()).toEqual(["dosya", "victim.json"]);
        expect(existsSync(join(syncDir(), "state"))).toBe(false);
    });

    const wrong = [
        "ABCDEF012345", "abcdef01234", "abcdef0123456", "abcdef01234g", "", "docs", "..", "a/b", "a\\b", "abcdef012345\n",
        123456789012, null, undefined, {}, ["abcdef012345"],
    ];
    for (const id of wrong) {
        it(`${JSON.stringify(id) ?? "no id at all"} is refused, and the answer to --json says so too`, async () => {
            store(JSON.stringify({ pairs: [makePair(id)] }));
            const r = await sync("list", "--json");
            expect(r.exitCode).toBe(2);
            const body = JSON.parse(r.stdout);
            expect(body.ok).toBe(false);
            expect(body.error).toContain("pair");
        });
    }

    it("the state functions refuse it as well, without touching the disk", () => {
        const victim = join(xdg, "victim.json");
        writeFileSync(victim, "{}");
        const evil = "../../../victim";
        expect(() => loadState(evil)).toThrow("pair id");
        expect(() => removeState(evil)).toThrow("pair id");
        expect(() => saveState({ pairId: evil, lastFullSyncAt: 0, files: {}, folders: {}, permanentFailures: {} })).toThrow("pair id");
        expect(readFileSync(victim, "utf8")).toBe("{}");
        expect(readdirSync(xdg)).toEqual(["victim.json"]);
    });
});

describe("ids the CLI made", () => {
    it("are accepted", async () => {
        const ids = ["", "/", "C:\\Users\\x", "/home/u/\u5831\u544A", "/a b", "\0"].flatMap(l => ["ws_1:", "ws_2:fld_9"].map(r => pairId(l, r)));
        for (const id of ids) expect(id).toMatch(/^[0-9a-f]{12}$/);
        store(JSON.stringify({ pairs: ids.map(makePair) }));
        const r = await sync("list", "--json");
        expect(r.exitCode).toBe(0);
        expect(JSON.parse(r.stdout).pairs.map((p: SyncPair) => p.id)).toEqual(ids);
    });
});

describe("a sync config that cannot be read", () => {
    it("is not taken for an empty one, so adding a pair does not drop the others", async () => {
        const text = `{ "pairs": [ ${JSON.stringify(makePair(pairId(folder, "ws_1:")))}, `; // cut off
        store(text);
        for (const args of [["list"], ["run"]]) {
            const r = await sync(...args);
            expect(r.exitCode).toBe(2);
            expect(r.stderr).toContain(configFile());
            expect(r.stderr).not.toContain("No sync pairs");
        }
        expect(readFileSync(configFile(), "utf8")).toBe(text);
    });

    it("an empty file, a missing one and an empty list mean no pairs, as before", async () => {
        for (const text of [null, "", "\n", "{}", JSON.stringify({ pairs: [] })]) {
            if (text !== null) store(text);
            const r = await sync("list");
            expect(r.exitCode).toBe(0);
            expect(r.stdout).toContain("No sync pairs");
        }
    });
});
