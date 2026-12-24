/**
 * The server does what it was asked, and the connection drops before its
 * answer arrives. On a connection that was used before, Bun then sends the
 * request again by itself. A second DELETE erases what the first one moved to
 * the trash, and a second POST makes another link and mails everybody again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { DosyaClient } from "../../src/client";
import { mayHaveArrived } from "../../src/errors";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

let server: Server;
let base = "";
/** Every request that changes something, as "METHOD path". */
let writes: string[] = [];
let states: Record<string, "live" | "trashed" | "purged"> = {};
let deletedAt = 1;
/** Whose first answer gets lost, after the server did its part. */
let lose = "";
/** The status of an answer that comes from something in between, instead of a lost one. */
let gateway = 0;

function answer(method: string, path: string): unknown {
    if (path === "/api/folders/tree") return { ok: true, folders: [{ id: "fld_a", name: "docs", parent_id: null }] };
    if (path === "/api/files") return { ok: true, files: [{ id: "file_a", name: "a.txt", folder_id: null, size_bytes: 1 }], pagination: { page: 1, per_page: 500, total: 1, total_pages: 1 } };
    if (path.endsWith("/share-email")) return { ok: true, share_url: "https://dosya.dev/s/1", access_mode: "public", sent: 1, failed: [] };
    if (path.endsWith("/share") || path.endsWith("/share-bundle")) return { ok: true, link: { id: "1", url: "https://dosya.dev/s/1", expires_at: null, file_count: 1 } };
    const id = path.split("/")[3];
    if (method === "PUT") states[id] = "live";
    if (method !== "DELETE") return { ok: true };
    const permanent = states[id] === "trashed";
    if (!permanent) deletedAt = 2;
    states[id] = permanent ? "purged" : "trashed";
    return { ok: true, permanent };
}

beforeAll(async () => {
    server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            const url = new URL(req.url!, "http://x");
            const call = `${req.method} ${url.pathname}`;
            if (req.method !== "GET") writes.push(call);
            const send = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
            if (url.searchParams.get("deleted") === "1") {
                const list = Object.keys(states).filter(id => states[id] === "trashed").map(id => ({ id, name: id, size_bytes: 1, deleted_at: id === "f2" ? deletedAt : 1 }));
                send({ ok: true, files: list, folders: [], pagination: { page: 1, total_pages: 1 } });
                // Somebody restores f2 as soon as the list is out.
                if (deletedAt === 1) states.f2 = "live";
                return;
            }
            const body = answer(req.method!, url.pathname);
            if (call !== lose) return send(body);
            lose = "";
            if (!gateway) return void req.socket.destroy();
            res.writeHead(gateway, { "content-type": "text/html" });
            res.end("<h1>Gateway</h1>");
        });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { writes = []; states = {}; deletedAt = 1; lose = ""; gateway = 0; });

const cli = (...args: string[]) => runCli(args, { DOSYA_API_BASE: base, DOSYA_API_KEY: "dos_test" });
const NO_ANSWER = "error: We got no answer, so the link may exist and the emails may be sent. Check 'dosya share list' before you run this again.\n";
const NO_LINK_ANSWER = "error: We got no answer, so the link may exist. Check 'dosya share list' before you run this again.\n";

describe("a DELETE whose answer gets lost", () => {
    it("trash empty does not erase what somebody restored", async () => {
        states = { f1: "trashed", f2: "trashed", f3: "trashed" };
        lose = "DELETE /api/files/f2";
        const res = await cli("trash", "empty", "--force", "-w", "ws_t");
        expect(states).toEqual({ f1: "purged", f2: "live", f3: "purged" });
        expect(writes).toEqual(["DELETE /api/files/f1", "DELETE /api/files/f2", "DELETE /api/files/f3", "PUT /api/files/f2"]);
        expect(res.stdout).toStartWith("Permanently deleted 2 items.\n1 item was restored while this ran: it was moved to the trash once more and put back,");
        expect([res.exitCode, res.stderr]).toEqual([0, ""]);
    });

    it("trash empty says so in plain words when it cannot tell what became of an item", async () => {
        states = { f1: "trashed", f3: "trashed" };
        lose = "DELETE /api/files/f3";
        const res = await cli("trash", "empty", "--force", "-w", "ws_t");
        expect(res.stderr).toBe("Failed: f3: The connection dropped before we got an answer. If somebody had just restored it, it may be in the trash again. To restore it: dosya trash restore f3 -w ws_t\n");
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 1 item.\n"]);
    });

    it("the client sends it once, on a connection that was used before", async () => {
        states = { f1: "live" };
        const client = new DosyaClient(base, "dos_test");
        await client.get("/api/files");
        lose = "DELETE /api/files/f1";
        await expect(client.del("/api/files/f1")).rejects.toThrow();
        expect([states.f1, writes]).toEqual(["trashed", ["DELETE /api/files/f1"]]);
    });
});

describe("whether the server may have acted", () => {
    // Bun 1.3 throws a plain Error with a code of its own, later versions a TypeError with the usual one.
    for (const [Kind, code, text, arrived] of [
        [Error, "ECONNRESET", "The socket connection was closed unexpectedly. See fetch()", true],
        [TypeError, "ECONNRESET", "ECONNRESET: The socket connection was closed unexpectedly. See fetch()", true],
        [Error, "ConnectionRefused", "Unable to connect. Is the computer able to access the url?", false],
        [TypeError, "ECONNREFUSED", "ECONNREFUSED: Unable to connect. Is the computer able to access the url?", false],
        [Error, "FailedToOpenSocket", "Was there a typo in the url or port?", false],
        [TypeError, "ENOTFOUND", "getaddrinfo ENOTFOUND api.example.test", false],
    ] as const) {
        it(`${arrived ? "yes" : "no"} for ${Kind.name} ${code}`, async () => {
            const real = globalThis.fetch;
            globalThis.fetch = (async () => { throw Object.assign(new Kind(text), { code }); }) as unknown as typeof fetch;
            try {
                const err = await new DosyaClient(base, "dos_test").request("/x", { method: "POST" }).catch(e => e);
                expect(mayHaveArrived(err)).toBe(arrived);
            } finally {
                globalThis.fetch = real;
            }
        });
    }
});

describe("a new link whose answer gets lost", () => {
    for (const [name, args, path, said] of [
        ["share email", ["email", "ws_t:a.txt", "--email", "a@example.test"], "/api/files/file_a/share-email", NO_ANSWER],
        ["share", ["ws_t:a.txt"], "/api/files/file_a/share", NO_LINK_ANSWER],
        ["share of a folder", ["ws_t:docs"], "/api/folders/fld_a/share", NO_LINK_ANSWER],
        ["share bundle", ["bundle", "ws_t:a.txt"], "/api/files/share-bundle", NO_LINK_ANSWER],
    ] as const) {
        it(`${name} asks once and says that the link may exist`, async () => {
            lose = `POST ${path}`;
            const res = await cli("share", ...args);
            expect(writes).toEqual([`POST ${path}`]);
            expect([res.exitCode, res.stdout, res.stderr]).toEqual([4, "", said]);
        });

        it(`${name} says the same when something in between gave up waiting`, async () => {
            lose = `POST ${path}`;
            gateway = 504;
            const res = await cli("share", ...args);
            expect(writes).toEqual([`POST ${path}`]);
            expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "", said]);
        });
    }

    it("--json says it too", async () => {
        lose = "POST /api/files/file_a/share-email";
        const res = await cli("share", "email", "ws_t:a.txt", "--email", "a@example.test", "--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: NO_ANSWER.slice(7, -1), exit_code: 4 });
        expect(res.exitCode).toBe(4);
    });

    it("a server that was never reached is told as it always was", async () => {
        const res = await runCli(["share", "email", "file_a", "--email", "a@example.test"], { DOSYA_API_BASE: "http://localhost:1", DOSYA_API_KEY: "dos_test" });
        expect(res.stderr).not.toContain("the link may exist");
        expect(res.exitCode).not.toBe(0);
    });
});
