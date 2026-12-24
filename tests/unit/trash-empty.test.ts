/**
 * `dosya trash empty` against a local API that keeps state. The list is read
 * first and the items go one by one, so somebody can restore one in between: a
 * plain DELETE then moves it to the trash a second time, and we put it back. A
 * very large folder goes in steps, and every answer says whether it was the
 * last one. All of it has to be told as it is, by a server that knows
 * `if_trashed` and by one that does not.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eraseItem } from "../../src/commands/trash";
import { NetworkError } from "../../src/errors";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

type State = "live" | "trashed" | "purged";
/** `deletedAt`: when it went to the trash, 1 unless it goes there again. */
interface File { id: string; name: string; state: State; deletedAt?: number }
/** `files`: how many are still in it. `parent`: the folder it lay in, which takes it along when it is erased. */
interface Folder extends File { files: number; parent?: string }
type Answer = Response | void | Promise<Response | void>;

/** What one request erases at most, 36,000 or so on the real server. */
const STEP = 400;

let server: ReturnType<typeof Bun.serve>;
let files: File[] = [];
let folders: Folder[] = [];
/** Every request that changes something, as "METHOD path?query". */
let writes: string[] = [];
/** Every question about a single item, as its path. */
let looks: string[] = [];
/** Whether the server honours `if_trashed`, as a newer one does. */
let honoursIfTrashed = false;
/** Runs once, after the first list was sent and before anything is erased. */
let afterList: () => void = () => {};
/** Runs before the trash is listed, for the nth time; an answer of its own takes the place of the API's. */
let listing: (nth: number) => Answer = () => {};
let listed = 0;
/** An answer of its own to a question about a single item takes the place of the API's. */
let looking: () => Response | void = () => {};
/** Runs before a write is looked at; an answer of its own takes the place of the API's. */
let before: (call: string, earlier: number) => Answer = () => {};

const file = (id: string) => files.find(f => f.id === id)!;
const folder = (id: string) => folders.find(f => f.id === id)!;
/** The item that a write is about. */
const about = (call: string) => [...files, ...folders].find(x => x.id === call.split("/")[3].split("?")[0])!;
const moveToTrash = (item: File) => { item.state = "trashed"; item.deletedAt = 2; };
const deletes = () => writes.filter(w => w.startsWith("DELETE "));
const refuse = (status: number, error: string, code?: string) => Response.json({ ok: false, error, ...(code ? { code } : {}) }, { status });

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        idleTimeout: 60,
        async fetch(req) {
            const url = new URL(req.url);
            const [, , kind, id] = url.pathname.split("/");
            const what = kind === "files" ? "file" : "folder";
            const find = () => (kind === "files" ? files : folders).find(x => x.id === id && x.state !== "purged");
            if (req.method === "GET" && id) {
                looks.push(url.pathname);
                const odd = looking();
                if (odd) return odd;
                const item = find();
                // A folder is found in the trash too, a file only outside of it.
                if (!item || (what === "file" && item.state !== "live")) return refuse(404, what === "file" ? "File not found" : "Folder not found");
                return Response.json({ ok: true, [what]: { id, name: item.name, ...(what === "folder" ? { is_deleted: item.state === "live" ? 0 : 1 } : {}) } });
            }
            if (req.method === "GET") {
                const other = await listing(++listed);
                if (other) return other;
                const answer = Response.json({
                    ok: true,
                    files: files.filter(f => f.state === "trashed").map(f => ({ id: f.id, name: f.name, size_bytes: 10, deleted_at: f.deletedAt ?? 1 })),
                    folders: folders.filter(f => f.state === "trashed").map(f => ({ id: f.id, name: f.name, deleted_at: f.deletedAt ?? 1, file_count: f.files, total_size_bytes: f.files })),
                    pagination: { page: 1, total_pages: 1 },
                });
                const then = afterList;
                afterList = () => {};
                then();
                return answer;
            }
            const call = `${req.method} ${url.pathname}${url.search}`;
            writes.push(call);
            const other = await before(call, writes.length - 1);
            if (other) return other;
            const item = find();
            if (!item) return refuse(404, what === "file" ? "File not found" : "Folder not found");
            if (req.method === "PUT") {
                if (item.state !== "trashed") return what === "file" ? refuse(404, "File not found or not deleted") : refuse(400, "This folder is not in the trash");
                item.state = "live";
                return Response.json({ ok: true });
            }
            if (item.state === "live") {
                if (honoursIfTrashed && url.searchParams.get("if_trashed") === "1") return refuse(409, `This ${what} is no longer in the trash, so we left it alone.`, "not_in_trash");
                moveToTrash(item);
                return Response.json({ ok: true, permanent: false });
            }
            if (what === "file") {
                item.state = "purged";
                return Response.json({ ok: true, permanent: true });
            }
            const fld = item as Folder;
            const gone = Math.min(STEP, fld.files);
            fld.files -= gone;
            if (fld.files > 0) return Response.json({ ok: true, permanent: true, complete: false, remaining: fld.files, files_affected: gone }, { status: 202 });
            fld.state = "purged";
            for (const inside of folders) if (inside.parent === fld.id) inside.state = "purged";
            return Response.json({ ok: true, permanent: true, complete: true, remaining: 0, files_affected: gone });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    writes = [];
    looks = [];
    listed = 0;
    honoursIfTrashed = false;
    afterList = () => {};
    listing = () => {};
    before = () => {};
    looking = () => {};
    files = ["a", "b", "c"].map(n => ({ id: `file_${n}`, name: `${n}.txt`, state: "trashed" }));
    folders = [];
});

const api = () => ({ DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
const empty = (...flags: string[]) => runCli(["trash", "empty", "-w", "ws_t", "--force", ...flags], api());

/** What a run says about restored items: a server that knows `if_trashed` does not touch them, another one moves them to the trash once more. */
const LINKS = "so share links made in the meantime have to be made again.";
const told = (n: number, honours: boolean) => honours
    ? (n === 1 ? "1 item was restored while this ran, so we left it alone.\n" : `${n} items were restored while this ran, so we left them alone.\n`)
    : (n === 1 ? `1 item was restored while this ran: it was moved to the trash once more and put back, ${LINKS}\n` : `${n} items were restored while this ran: they were moved to the trash once more and put back, ${LINKS}\n`);

describe("trash empty, ordinary use", () => {
    it("erases every file and folder, with one request each", async () => {
        folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }];
        const res = await empty();
        expect([...files, ...folders].map(x => x.state)).toEqual(["purged", "purged", "purged", "purged"]);
        expect([writes.length, listed, looks]).toEqual([4, 2, []]);
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 4 items.\n", ""]);
    });

    it("says so in --json", async () => {
        const res = await empty("--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 3, kept: 0, put_back: 0, remaining: 0, failures: [] });
        expect(res.exitCode).toBe(0);
    });
});

describe("trash empty with nothing in the trash", () => {
    beforeEach(() => { files = []; });

    it("prints JSON when it was asked for JSON", async () => {
        const res = await empty("--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 0, kept: 0, put_back: 0, remaining: 0, failures: [] });
        expect([res.exitCode, res.stderr]).toEqual([0, ""]);
    });

    it("prints the sentence otherwise", async () => {
        const res = await empty();
        expect([res.exitCode, res.stdout]).toEqual([0, "Trash is already empty.\n"]);
    });
});

for (const [name, honours] of [["a server that does not know if_trashed", false], ["a server that honours if_trashed", true]] as const) {
    describe(`trash empty while somebody restores something, ${name}`, () => {
        beforeEach(() => {
            honoursIfTrashed = honours;
            folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }];
        });

        it("a restored file stays restored and is not called deleted", async () => {
            afterList = () => { file("file_a").state = "live"; };
            const res = await empty();
            expect(file("file_a").state).toBe("live");
            expect(deletes().filter(d => d.includes("file_a")).length).toBe(1);
            expect(res.stdout).toBe("Permanently deleted 3 items.\n" + told(1, honours));
            expect([res.exitCode, res.stderr]).toEqual([0, ""]);
        });

        it("nothing but a restored file", async () => {
            files = [files[0]];
            folders = [];
            afterList = () => { file("file_a").state = "live"; };
            const res = await empty();
            expect(file("file_a").state).toBe("live");
            expect([res.exitCode, res.stdout]).toEqual([0, "Permanently deleted 0 items.\n" + told(1, honours)]);
        });

        it("several", async () => {
            afterList = () => { file("file_b").state = "live"; folder("fld_old").state = "live"; };
            const res = await empty();
            expect([res.exitCode, res.stdout]).toEqual([0, "Permanently deleted 2 items.\n" + told(2, honours)]);
        });

        it("a restored folder too, and --json counts both as kept", async () => {
            afterList = () => { file("file_b").state = "live"; folder("fld_old").state = "live"; };
            const res = await empty("--json");
            expect([file("file_b").state, folder("fld_old").state, folder("fld_old").files]).toEqual(["live", "live", 12]);
            expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 2, kept: 2, put_back: honours ? 0 : 2, remaining: 0, failures: [] });
            expect(res.exitCode).toBe(0);
        });

        it("a large folder that is restored between two steps loses nothing more, and that is a failure", async () => {
            folder("fld_old").files = 3 * STEP;
            before = call => { if (call.startsWith("DELETE /api/folders/") && deletes().filter(d => d.includes("fld_old")).length === 2) folder("fld_old").state = "live"; };
            const res = await empty();
            expect(folder("fld_old")).toMatchObject({ state: "live", files: 2 * STEP });
            expect(deletes().filter(d => d.includes("fld_old")).length).toBe(2);
            expect(res.stderr).toBe(`Failed: old: restored while this ran, after ${STEP} of its files had been deleted for good. `
                + (honours ? "We left the rest alone.\n" : `The rest was moved to the trash once more and put back, ${LINKS}\n`));
            expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 3 items.\n"]);
        });
    });
}

describe("trash empty when two runs empty the same trash at once", () => {
    it("loses nothing that was restored, and what the other run erased is no failure", async () => {
        honoursIfTrashed = true;
        files = Array.from({ length: 40 }, (_, i) => ({ id: `file_${i}`, name: `${i}.txt`, state: "trashed" }));
        const back = files.filter((_, i) => i % 4 === 1);
        // Both runs have the whole list before anything is restored or erased.
        let both = () => {};
        const read = new Promise<void>(done => { both = done; });
        listing = async nth => {
            if (nth === 2) both();
            if (nth <= 2) await read;
        };
        before = async (_, earlier) => {
            if (earlier === 0) for (const f of back) f.state = "live";
            await Bun.sleep(earlier % 7);
        };
        const runs = await Promise.all([empty("--json"), empty("--json")]);
        expect(back.map(f => f.state)).toEqual(Array(10).fill("live"));
        expect([deletes().length, writes.length]).toEqual([80, 80]);
        for (const run of runs) {
            expect(JSON.parse(run.stdout)).toEqual({ ok: true, purged: 30, kept: 10, put_back: 0, remaining: 0, failures: [] });
            expect([run.exitCode, run.stderr]).toEqual([0, ""]);
        }
    });
});

describe("trash empty when an item is gone before its turn", () => {
    it("a folder that lay in another one went with it", async () => {
        folders = [
            { id: "fld_projects", name: "Projects", state: "trashed", files: 5 },
            { id: "fld_drafts", name: "Drafts", state: "trashed", files: 2, parent: "fld_projects" },
        ];
        const res = await empty();
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 5 items.\n", ""]);
    });

    it("so did a file that somebody else erased", async () => {
        afterList = () => { file("file_b").state = "purged"; };
        const res = await empty("--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 3, kept: 0, put_back: 0, remaining: 0, failures: [] });
        expect([res.exitCode, res.stderr]).toEqual([0, ""]);
    });

    it("is a failure when the trash still lists it", async () => {
        before = call => { if (about(call).id === "file_a") return refuse(404, "File not found"); };
        const res = await empty();
        expect(res.stderr).toBe("Failed: a.txt: the server does not find it, although it is still in the trash. Run the command again.\n");
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 2 items.\n1 item still in the trash.\n"]);
    });

    it("a 404 that does not come from the API says nothing about the item", async () => {
        const page = () => new Response("<h1>Not Found</h1>", { status: 404, headers: { "content-type": "text/html" } });
        before = page;
        listing = nth => { if (nth > 1) return page(); };
        const res = await empty("--json");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 1, purged: 0, kept: 0, remaining: null, failures: [{ target: "a.txt" }, { target: "b.txt" }, { target: "c.txt" }] });
        expect(res.exitCode).toBe(1);
    });
});

describe("trash empty when there is nothing to put back", () => {
    beforeEach(() => {
        folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }];
        afterList = () => { file("file_a").state = "live"; folder("fld_old").state = "live"; };
    });

    for (const [why, status] of [["the first put-back arrived and only its answer got lost", 500], ["somebody restored it again while we had to wait", 429]] as const) {
        it(`counts it as kept: ${why}`, async () => {
            before = call => {
                if (!call.startsWith("PUT ") || writes.filter(w => w === call).length > 1) return;
                about(call).state = "live";
                return new Response(null, { status, headers: { "retry-after": "0" } });
            };
            const res = await empty("--json");
            expect([file("file_a").state, folder("fld_old").state]).toEqual(["live", "live"]);
            expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 2, kept: 2, put_back: 2, remaining: 0, failures: [] });
            expect([res.exitCode, res.stderr]).toEqual([0, ""]);
        });
    }

    it("looks too when no answer comes at all", async () => {
        const client = {
            request: async (_: string, opts?: { method?: string }) => {
                if (opts?.method === "PUT") throw new NetworkError("Request timed out after 30s.");
                return { ok: true, status: 200, data: opts?.method === "DELETE" ? { permanent: false } : { file: { id: "file_x" } } };
            },
        };
        expect(await eraseItem(client as never, "ws_t", { kind: "file", id: "file_x", name: "x", size_bytes: 1, deleted_at: 1 })).toBe("put_back");
    });

    it("says that somebody else erased it, and names no command that cannot work", async () => {
        before = call => { if (call.startsWith("PUT ")) about(call).state = "purged"; };
        const res = await empty();
        const said = "restored while this ran, but the server moved it to the trash again, and somebody else deleted it for good before we could put it back.";
        expect(res.stderr).toBe(`Failed: a.txt: ${said}\nFailed: old: ${said}\n`);
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 2 items.\n"]);
    });
});

describe("trash empty when the put-back meets a 404 that does not come from the API", () => {
    const page = () => new Response("<h1>Not Found</h1>", { status: 404, headers: { "content-type": "text/html" } });
    beforeEach(() => {
        folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }];
        afterList = () => { file("file_a").state = "live"; folder("fld_old").state = "live"; };
        before = call => { if (call.startsWith("PUT ")) return page(); };
    });

    for (const [name, alsoLook] of [["for the restore alone", false], ["for the look at the item too", true]] as const) {
        it(`does not call the item deleted: ${name}`, async () => {
            if (alsoLook) looking = page;
            const res = await empty();
            expect([file("file_a").state, folder("fld_old").state]).toEqual(["trashed", "trashed"]);
            const lines = res.stderr.trimEnd().split("\n");
            expect(lines.length).toBe(2);
            for (const [line, id] of [[lines[0], "file_a"], [lines[1], "fld_old"]]) {
                expect(line).toContain("we could not put it back");
                expect(line).toEndWith(`To restore it: dosya trash restore ${id} -w ws_t`);
            }
            expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 2 items.\n2 items still in the trash.\n"]);
        });
    }

    it("trash restore does not say that it is not in the trash", async () => {
        afterList = () => {};
        looking = page;
        const res = await runCli(["trash", "restore", "-w", "ws_t", "a.txt", "fld_old"], api());
        expect(res.stderr).not.toContain("not found in trash");
        expect([res.exitCode, res.stdout]).toEqual([1, "Restored 0 items.\n"]);
    });
});

describe("trash empty when a DELETE gets no answer in time", () => {
    const TIMED_OUT = "Request timed out after 1s. Check your connection or try again.";
    const MAY_BE_BACK = (id: string) => `If somebody had just restored it, it may be in the trash again. To restore it: dosya trash restore ${id} -w ws_t`;
    /** The server does its part of the nth DELETE for this item, and answers too late. */
    const late = (id: string, act: (item: File) => void, nth = 1) => {
        const others = before;
        before = async (call, earlier) => {
            if (!call.startsWith("DELETE ") || about(call).id !== id || deletes().filter(d => d.includes(id)).length !== nth) return others(call, earlier);
            act(about(call));
            await Bun.sleep(1_500);
            return refuse(500, "Too late");
        };
    };
    beforeEach(() => { folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }]; });

    for (const id of ["file_b", "fld_old"]) {
        it(`puts back what somebody had restored (${id})`, async () => {
            const item = [...files, ...folders].find(x => x.id === id)!;
            afterList = () => { item.state = "live"; };
            late(id, moveToTrash);
            const res = await empty("--timeout", "1");
            expect(item.state).toBe("live");
            expect(deletes().filter(d => d.includes(id)).length).toBe(1);
            expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 3 items.\n" + told(1, false), ""]);
        });
    }

    it("--json counts it as put back", async () => {
        afterList = () => { file("file_b").state = "live"; };
        late("file_b", moveToTrash);
        const res = await empty("--json", "--timeout", "1");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 3, kept: 1, put_back: 1, remaining: 0, failures: [] });
    });

    it("names the restore command when it cannot be put back", async () => {
        afterList = () => { file("file_b").state = "live"; };
        before = call => { if (call.startsWith("PUT ")) return refuse(409, "A file is in the way", "name_conflict"); };
        late("file_b", moveToTrash);
        const res = await empty("--timeout", "1");
        expect(res.stderr).toBe("Failed: b.txt: restored while this ran, but the server moved it to the trash again and we could not put it back (A file is in the way). To restore it: dosya trash restore file_b -w ws_t\n");
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 3 items.\n1 item still in the trash.\n"]);
    });

    it("leaves an item alone that nobody restored", async () => {
        late("file_b", () => {});
        const res = await empty("--timeout", "1");
        expect(writes.filter(w => w.startsWith("PUT "))).toEqual([]);
        expect(res.stderr).toBe(`Failed: b.txt: ${TIMED_OUT}\n`);
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 3 items.\n1 item still in the trash.\n"]);
    });

    it("says what may have happened when the trash does not list it", async () => {
        late("file_b", item => { item.state = "purged"; });
        const res = await empty("--timeout", "1");
        expect(res.stderr).toBe(`Failed: b.txt: ${TIMED_OUT} ${MAY_BE_BACK("file_b")}\n`);
        expect(res.exitCode).toBe(1);
    });

    it("and when the trash cannot be read", async () => {
        afterList = () => { file("file_b").state = "live"; };
        late("file_b", moveToTrash);
        listing = nth => { if (nth > 1) return refuse(403, "This key does not work from here"); };
        const res = await empty("--timeout", "1");
        expect(res.stderr).toBe(`Failed: b.txt: ${TIMED_OUT} ${MAY_BE_BACK("file_b")}\n`);
        expect(res.exitCode).toBe(1);
    });

    it("puts back the rest of a large folder, and does not forget what it lost", async () => {
        folder("fld_old").files = 3 * STEP;
        late("fld_old", moveToTrash, 2);
        const res = await empty("--timeout", "1");
        expect(folder("fld_old")).toMatchObject({ state: "live", files: 2 * STEP });
        expect(res.stderr).toBe(`Failed: old: restored while this ran, after ${STEP} of its files had been deleted for good. The rest was moved to the trash once more and put back, ${LINKS}\n`);
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 3 items.\n"]);
    });
});

describe("trash empty when a restored item cannot be put back", () => {
    beforeEach(() => {
        afterList = () => { file("file_a").state = "live"; };
    });
    const taken = 'A file named "a.txt" already exists in this folder - rename or move it first';

    it("says that it is in the trash again, and how to restore it", async () => {
        before = call => { if (call.startsWith("PUT ")) return refuse(409, taken, "name_conflict"); };
        const res = await empty();
        expect(file("file_a").state).toBe("trashed");
        expect(deletes().filter(d => d.includes("file_a")).length).toBe(1);
        expect(res.stderr).toBe("Failed: a.txt: restored while this ran, but the server moved it to the trash again and we could not put it back "
            + `(${taken}). To restore it: dosya trash restore file_a -w ws_t\n`);
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 2 items.\n1 item still in the trash.\n"]);
    });

    it("does not forget what a large folder had lost by then", async () => {
        afterList = () => {};
        folders = [{ id: "fld_old", name: "old", state: "trashed", files: 3 * STEP }];
        before = call => {
            if (call.startsWith("PUT ")) return refuse(409, "A folder is in the way", "name_conflict");
            if (deletes().filter(d => d.includes("fld_old")).length === 2) folder("fld_old").state = "live";
        };
        const res = await empty();
        expect(folder("fld_old")).toMatchObject({ state: "trashed", files: 2 * STEP });
        expect(res.stderr).toBe(`Failed: old: restored while this ran, after ${STEP} of its files had been deleted for good, but the server moved it to the trash again and we could not put it back `
            + "(A folder is in the way). To restore it: dosya trash restore fld_old -w ws_t\n");
        expect(res.exitCode).toBe(1);
    });

    for (const [when, then] of [
        ["the trash cannot be read any more", () => { listing = nth => { if (nth > 1) return refuse(403, "This key does not work from here"); }; }],
        ["it has left the trash since", () => { const refused = before; before = (call, earlier) => { if (about(call).id === "file_c") file("file_a").state = "purged"; return refused(call, earlier); }; }],
    ] as const) {
        it(`names the restore command only when it is in the trash: ${when}`, async () => {
            before = call => { if (call.startsWith("PUT ")) return refuse(409, taken, "name_conflict"); };
            then();
            const res = await empty();
            expect(res.stderr).toBe("Failed: a.txt: restored while this ran, but the server moved it to the trash again and we could not put it back "
                + `(${taken}). We do not know where it is now. To look for it: dosya trash list -w ws_t\n`);
            expect(res.exitCode).toBe(1);
        });
    }

    it("exits 75 when the service was paused just then", async () => {
        before = call => { if (call.startsWith("PUT ")) return refuse(503, "Paused", "surface_disabled"); };
        const res = await empty("--json");
        expect(res.exitCode).toBe(75);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled", purged: 2, kept: 0, remaining: 1, failures: [{ target: "a.txt" }] });
    });
});

describe("trash empty with a folder that is too large for one request", () => {
    beforeEach(() => {
        files = [];
        folders = [{ id: "fld_big", name: "big", state: "trashed", files: 3.5 * STEP }];
    });

    it("goes on until the server says it is done", async () => {
        const res = await empty();
        expect(folder("fld_big").state).toBe("purged");
        expect(deletes()).toEqual(Array(4).fill("DELETE /api/folders/fld_big?if_trashed=1"));
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 1 item.\n", ""]);
    });

    it("stops when a step erased nothing, and says what is left", async () => {
        before = (_, earlier) => { if (earlier === 2) return Response.json({ ok: true, permanent: true, complete: false, remaining: 600, files_affected: 0 }, { status: 202 }); };
        const res = await empty();
        expect(deletes().length).toBe(3);
        expect(res.stderr).toBe("Failed: big: 600 files are still in it. Run the command again.\n");
        expect([res.exitCode, res.stdout]).toEqual([1, "Permanently deleted 0 items.\n1 item still in the trash.\n"]);
    });

    it("stops after 50 steps, and a second run finishes it", async () => {
        folder("fld_big").files = 50 * STEP + 1;
        const first = await empty("--json");
        expect(deletes().length).toBe(50);
        expect(JSON.parse(first.stdout)).toEqual({
            ok: false, error: "big: 1 file is still in it. Run the command again.", exit_code: 1,
            purged: 0, kept: 0, put_back: 0, remaining: 1, failures: [{ target: "big", error: "1 file is still in it. Run the command again." }],
        });
        expect(first.exitCode).toBe(1);
        expect((await empty()).stdout).toBe("Permanently deleted 1 item.\n");
    });

    it("a step that fails is not repeated, and the files that are gone are not forgotten", async () => {
        before = (_, earlier) => { if (earlier === 1) return refuse(500, "Could not delete folder"); };
        const res = await empty();
        expect(deletes().length).toBe(2);
        expect(res.stderr).toBe(`Failed: big: Could not delete folder. ${2.5 * STEP} files are still in it. Run the command again.\n`);
        expect(res.exitCode).toBe(1);
    });

    it("a first step that fails is told as it always was", async () => {
        before = () => refuse(403, "This folder contains a locked file and cannot be purged");
        const res = await empty();
        expect(deletes().length).toBe(1);
        expect(res.stderr).toBe("Failed: big: This folder contains a locked file and cannot be purged\n");
        expect(res.exitCode).toBe(5);
    });

    it("exits 75 when the service is paused on the way", async () => {
        before = (_, earlier) => { if (earlier === 1) return refuse(503, "Paused", "surface_disabled"); };
        const res = await empty("--json");
        expect(res.exitCode).toBe(75);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 75, code: "surface_disabled", purged: 0, remaining: 1 });
        expect(JSON.parse(res.stdout).failures[0].error).toEndWith(`. ${2.5 * STEP} files are still in it. Run the command again.`);
    });

    it("counts as deleted when somebody else finished it", async () => {
        before = (_, earlier) => { if (earlier === 1) folder("fld_big").state = "purged"; };
        const res = await empty();
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 1 item.\n", ""]);
    });

    it("a step may take minutes, a single file has the usual time limit", async () => {
        const limits: unknown[] = [];
        const client = { request: async (_: string, opts: { timeout?: number }) => { limits.push(opts.timeout); return { ok: true, data: { ok: true, permanent: true } }; } };
        const row = { id: "x", name: "x", deleted_at: 1 };
        await eraseItem(client as never, "ws_t", { ...row, kind: "folder", file_count: 1, total_size_bytes: 1 });
        await eraseItem(client as never, "ws_t", { ...row, kind: "file", size_bytes: 1 });
        expect(limits).toEqual([300_000, undefined]);
    });
});

describe("trash empty with a server that only answers ok", () => {
    it("counts what is gone as deleted, after one DELETE each", async () => {
        folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }];
        before = call => {
            if (!call.startsWith("DELETE ")) return;
            const id = call.split("/")[3].split("?")[0];
            [...files, ...folders].find(x => x.id === id)!.state = "purged";
            return Response.json({ ok: true });
        };
        const res = await empty();
        expect(deletes().length).toBe(4);
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 4 items.\n", ""]);
    });
});

describe("trash empty when the trash cannot be read once more", () => {
    beforeEach(() => {
        listing = nth => { if (nth > 1) return refuse(403, "This key does not work from here"); };
    });

    it("--json does not say that nothing is left", async () => {
        before = call => { if (about(call).id === "file_a") return refuse(403, "This file is locked and cannot be deleted"); };
        const res = await empty("--json");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, purged: 2, kept: 0, put_back: 0, remaining: null, failures: [{ target: "a.txt" }] });
        expect(res.exitCode).toBe(1);
    });

    it("the text says that we do not know", async () => {
        const res = await empty();
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Permanently deleted 3 items.\nWe could not check what is still in the trash.\n", ""]);
    });

    it("an item that the server did not find is not called deleted", async () => {
        before = call => { if (about(call).id !== "file_c") return refuse(404, "File not found"); };
        const said = "the server did not find it, and we could not check whether it is still in the trash. Run the command again.";
        const text = await empty();
        expect([text.exitCode, text.stdout, text.stderr]).toEqual([1, "Permanently deleted 1 item.\nWe could not check what is still in the trash.\n", `Failed: a.txt: ${said}\nFailed: b.txt: ${said}\n`]);
        file("file_c").state = "trashed";
        listed = 0;
        const json = await empty("--json");
        expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, exit_code: 1, purged: 1, kept: 0, remaining: null, failures: [{ target: "a.txt", error: said }, { target: "b.txt", error: said }] });
    });
});

// Windows ends a process that is told to stop without asking it.
describe.skipIf(process.platform === "win32")("trash empty when it is interrupted", () => {
    let config = "";
    beforeEach(() => { config = mkdtempSync(join(tmpdir(), "dosya-trash-")); });
    afterEach(() => rmSync(config, { recursive: true, force: true }));

    /** Ctrl+C while the answer to one request is on its way. `act`: what that request still did. */
    async function interruptAt(at: (call: string) => boolean, act: (item: File) => void = () => {}) {
        let reached = () => {};
        const there = new Promise<void>(done => { reached = done; });
        const others = before;
        before = (call, earlier) => {
            if (!at(call)) return others(call, earlier);
            if (call !== "list") act(about(call));
            reached();
            return new Promise(() => {}); // the answer never comes
        };
        const run = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../../src/index.ts"), "trash", "empty", "-w", "ws_t", "--force"], {
            cwd: join(import.meta.dir, "../.."), env: { ...process.env, ...api(), XDG_CONFIG_HOME: config }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        });
        await there;
        run.kill("SIGINT");
        const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
        return { stdout, stderr, exitCode: await run.exited };
    }
    const deleting = (name: string) => `\nStopped while "${name}.txt" was being deleted. If somebody had just restored it, it may be in the trash again. To restore it: dosya trash restore file_${name} -w ws_t`;
    const movedAgain = '\n"a.txt" was restored while this ran, but the server moved it to the trash again, and we may not have put it back. To restore it: dosya trash restore file_a -w ws_t';

    it("names the restore command while an item is on its way out", async () => {
        afterList = () => { file("file_a").state = "live"; };
        const res = await interruptAt(call => call.startsWith("DELETE /api/files/file_a"), item => { item.state = "trashed"; });
        expect(res).toEqual({ exitCode: 130, stdout: "", stderr: `${deleting("a")}\nInterrupted.\n` });
        expect(file("file_a").state).toBe("trashed");
    });

    it("and before it is put back", async () => {
        afterList = () => { file("file_a").state = "live"; };
        const res = await interruptAt(call => call.startsWith("PUT "));
        expect(res).toEqual({ exitCode: 130, stdout: "", stderr: `${movedAgain}\nInterrupted.\n` });
        expect(file("file_a").state).toBe("trashed");
    });

    it("and later in the run, when it could not be put back", async () => {
        afterList = () => { file("file_a").state = "live"; };
        before = call => { if (call.startsWith("PUT ")) return refuse(409, "A file is in the way", "name_conflict"); };
        const res = await interruptAt(call => call.startsWith("DELETE /api/files/file_c"));
        expect(res).toEqual({ exitCode: 130, stdout: "", stderr: `${movedAgain}${deleting("c")}\nInterrupted.\n` });
    });

    it("but says nothing about an item that is back or gone", async () => {
        afterList = () => { file("file_a").state = "live"; };
        const res = await interruptAt(call => call.startsWith("DELETE /api/files/file_c"));
        expect([file("file_a").state, file("file_b").state]).toEqual(["live", "purged"]);
        expect(res).toEqual({ exitCode: 130, stdout: "", stderr: `${deleting("c")}\nInterrupted.\n` });
    });
});

describe("trash restore when the answer got lost", () => {
    const restore = (...refs: string[]) => runCli(["trash", "restore", "-w", "ws_t", ...refs], api());
    beforeEach(() => { folders = [{ id: "fld_old", name: "old", state: "trashed", files: 12 }]; });

    it("sees that the items are back", async () => {
        before = call => {
            if (writes.filter(w => w === call).length > 1) return;
            about(call).state = "live";
            return new Response(null, { status: 500 });
        };
        const res = await restore("a.txt", "fld_old");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Restored 2 items.\n", ""]);
    });

    it("an item that somebody erased meanwhile is not found in the trash", async () => {
        before = call => { about(call).state = "purged"; };
        const res = await restore("a.txt");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "Restored 0 items.\n", "Failed: a.txt: not found in trash\n"]);
    });

    it("does not look when the answer leaves nothing open", async () => {
        for (const [status, error] of [[409, "A file is in the way"], [500, "Could not restore"]] as const) {
            before = () => refuse(status, error);
            const res = await restore("a.txt");
            expect([res.exitCode, res.stderr]).toEqual([1, `Failed: a.txt: ${error}\n`]);
        }
        expect(looks).toEqual([]);
    });

    it("a refusal is told as it always was", async () => {
        before = () => refuse(403, "You don't have permission to restore this file");
        const res = await restore("a.txt");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([5, "Restored 0 items.\n", "Failed: a.txt: You don't have permission to restore this file\n"]);
    });
});
