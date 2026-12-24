/**
 * A file somebody deletes in the synced folder goes to the trash on dosya and
 * can be restored from there, however often the delete arrives.
 *
 * It can arrive twice. A run that got no answer, or was told of a failure,
 * keeps the record, so the next one asks again when the listing still shows
 * the file. To the API a plain DELETE of a file that is in the trash already
 * means "delete it for good".
 *
 * Whole runs against a server on a real socket, so that the line can really
 * drop: it does the work first and then loses or spoils its answer.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdtempSync, writeFileSync, rmSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { loadState, saveState } from "../../src/sync/state";
import type { SyncFileRecord, SyncPair } from "../../src/sync/types";

type Place = "live" | "trash" | "gone";
/** What happens to the answer of one DELETE. The work is done before it, except for a refusal. */
type Answer = "ok" | "line drops" | "502" | "403";

const api = {
    files: new Map<string, Place>(),
    /** What the listing shows. It can be behind what is really there. */
    listed: [] as string[],
    answers: [] as Answer[],
    deletes: [] as string[],
};

/** The API's rules for DELETE /api/files/:id. */
function del(id: string, trashOnly: boolean): { status: number; body: Record<string, unknown> } {
    const place = api.files.get(id) ?? "gone";
    if (place === "gone") return { status: 404, body: { ok: false, error: "File not found" } };
    if (place === "trash" && trashOnly) return { status: 200, body: { ok: true, already_trashed: true } };
    api.files.set(id, place === "live" ? "trash" : "gone");
    return { status: 200, body: { ok: true, permanent: place === "trash" } };
}

let server: Server;
let base: string;

beforeAll(async () => {
    server = createServer((req, res) => {
        const url = new URL(req.url!, "http://localhost");
        const answer = (status: number, body: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (url.pathname === "/api/sync/snapshot") {
            const files = api.listed.map(id => ({
                id, name: `${id}.txt`, size_bytes: 1, mime_type: null, folder_id: "fld_root", updated_at: 100, current_version: 1,
            }));
            return answer(200, { ok: true, files, folders: [], nextCursor: null, hasMore: false });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/api/files/")) {
            const id = url.pathname.slice("/api/files/".length);
            const how = api.answers.shift() ?? "ok";
            api.deletes.push(id);
            if (how === "403") return answer(403, { ok: false, error: "This file is locked and cannot be deleted" });
            const { status, body } = del(id, url.searchParams.get("trash_only") === "1");
            if (how === "line drops") return void req.socket.destroy();
            if (how === "502") return answer(502, { ok: false, error: "Bad gateway" });
            return answer(status, body);
        }
        answer(404, { ok: false, error: "Not found" });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

let root: string;
let config: string;
let configBefore: string | undefined;
const pair = (): SyncPair => ({
    id: "pr", local: root, remoteWorkspaceId: "ws_t", remoteFolderId: "fld_root",
    syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0,
});

/** a, b and c are synced. Then somebody deletes a on this computer. */
beforeEach(() => {
    configBefore = process.env.XDG_CONFIG_HOME;
    config = mkdtempSync(join(tmpdir(), "dosya-del-cfg-"));
    process.env.XDG_CONFIG_HOME = config;
    root = mkdtempSync(join(tmpdir(), "dosya-del-root-"));
    const files: Record<string, SyncFileRecord> = {};
    for (const id of ["a", "b", "c"]) {
        writeFileSync(join(root, `${id}.txt`), "x");
        files[id] = {
            remoteId: id, remoteName: `${id}.txt`, remoteFolderId: "fld_root", remoteSize: 1, remoteUpdatedAt: 100, remoteVersion: 1,
            localPath: `${id}.txt`, localSize: 1, localMtimeMs: statSync(join(root, `${id}.txt`)).mtimeMs, syncedAt: 100,
        };
    }
    saveState({ pairId: "pr", lastFullSyncAt: 100, files, folders: {}, permanentFailures: {} });
    rmSync(join(root, "a.txt"));
    api.files = new Map([["a", "live"], ["b", "live"], ["c", "live"]]);
    api.listed = ["a", "b", "c"];
    api.answers = [];
    api.deletes = [];
});
afterEach(() => {
    if (configBefore === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = configBefore;
    rmSync(root, { recursive: true, force: true });
    rmSync(config, { recursive: true, force: true });
});

const run = () => runCycle(new DosyaClient(base, "dos_test"), pair(), false);
const recorded = () => Object.keys(loadState("pr").files).sort();

describe("a delete that arrives twice", () => {
    it("leaves the file in the trash when the line drops before the answer", async () => {
        api.answers = ["line drops"];
        const first = await run();

        // Asked once: fetch repeats a DELETE by itself, but only on a connection that was used before.
        expect(api.deletes).toEqual(["a"]);
        expect(api.files.get("a")).toBe("trash");
        expect(first.failures.map(f => f.path)).toEqual(["a.txt"]);
        expect(recorded()).toEqual(["a", "b", "c"]);

        const second = await run();
        expect(api.deletes).toEqual(["a", "a"]);
        expect(api.files.get("a")).toBe("trash");
        expect(second.failures).toEqual([]);
        expect(recorded()).toEqual(["b", "c"]);
    });

    it("leaves the file in the trash when the next run asks again after a 502", async () => {
        api.answers = ["502"];
        const first = await run();
        expect(first.failures.map(f => f.path)).toEqual(["a.txt"]);
        expect(recorded()).toEqual(["a", "b", "c"]);

        // The listing is behind and still shows the file.
        const second = await run();
        expect(api.deletes).toEqual(["a", "a"]);
        expect(api.files.get("a")).toBe("trash");
        expect(second.failures).toEqual([]);
        expect(recorded()).toEqual(["b", "c"]);
    });
});

describe("a delete with nothing left to do", () => {
    it("is done when the file is not on the server any more", async () => {
        api.files.set("a", "gone");
        const r = await run();
        expect(api.deletes).toEqual(["a"]);
        expect(r.failures).toEqual([]);
        expect(recorded()).toEqual(["b", "c"]);
    });

    it("a refusal is still a failure, and the file stays tracked", async () => {
        api.answers = ["403"];
        const r = await run();
        expect(r.failures).toHaveLength(1);
        expect(r.failures[0].path).toBe("a.txt");
        expect(r.failures[0].error).toContain("This file is locked and cannot be deleted");
        expect(api.files.get("a")).toBe("live");
        expect(recorded()).toEqual(["a", "b", "c"]);
    });
});
