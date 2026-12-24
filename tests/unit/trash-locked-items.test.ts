/**
 * The trash leaves out what was deleted from a folder that is locked for this
 * person, and says so with `locked_items_hidden`. "Trash is empty." is not
 * true then, and neither is an emptied trash without a word about the rest.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const NOTE = "Some items are not shown because they were deleted from a locked folder. Unlock the folder in the web app to see them.";

let server: ReturnType<typeof Bun.serve>;
/** The files of each page of the trash. */
let pages: string[][] = [];
/** The pages on which something was left out. */
let hidden: number[] = [];
let writes: string[] = [];
/** Runs before every page; an answer of its own takes the place of the API's. */
let listing: () => Response | void = () => {};

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (req.method === "GET") {
                const other = listing();
                if (other) return other;
                const page = Number(url.searchParams.get("page"));
                return Response.json({
                    ok: true,
                    files: (pages[page - 1] ?? []).map(name => ({ id: `file_${name}`, name, size_bytes: 10, deleted_at: 1 })),
                    folders: [],
                    pagination: { page, total_pages: pages.length },
                    ...(hidden.includes(page) ? { locked_items_hidden: true } : {}),
                });
            }
            writes.push(`${req.method} ${url.pathname}`);
            pages = pages.map(names => names.filter(name => `file_${name}` !== url.pathname.split("/")[3]));
            return Response.json({ ok: true, permanent: true });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    pages = [[]];
    hidden = [1];
    writes = [];
    listing = () => {};
});

const trash = (...args: string[]) => runCli(["trash", ...args, "-w", "ws_t"], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("trash list when items of a locked folder are left out", () => {
    it("does not call the trash empty", async () => {
        const res = await trash("list");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, `${NOTE}\n`, ""]);
    });

    it("says it beside the table, which stays only the table", async () => {
        pages = [["a.txt"]];
        const res = await trash("list");
        const lines = res.stdout.trimEnd().split("\n");
        expect([lines.length, lines[2].trim().split(/\s+/).pop()]).toEqual([3, "file_a.txt"]);
        expect([res.exitCode, res.stderr]).toEqual([0, `${NOTE}\n`]);
    });

    it("says it when only a later page left something out", async () => {
        pages = [["a.txt"], [], ["b.txt"]];
        hidden = [2];
        expect((await trash("list")).stderr).toBe(`${NOTE}\n`);
        expect(JSON.parse((await trash("list", "--json")).stdout)).toMatchObject({ files: [{ name: "a.txt" }, { name: "b.txt" }], locked_items_hidden: true });
    });

    it("--json has the field", async () => {
        const res = await trash("list", "--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, files: [], folders: [], locked_items_hidden: true });
    });
});

describe("trash empty when items of a locked folder are left out", () => {
    it("does not call the trash empty, and asks for nothing", async () => {
        const text = await trash("empty");
        expect([text.exitCode, text.stdout, text.stderr]).toEqual([0, `${NOTE}\n`, ""]);
        const json = await trash("empty", "--json");
        expect(JSON.parse(json.stdout)).toEqual({ ok: true, purged: 0, kept: 0, put_back: 0, remaining: 0, failures: [], locked_items_hidden: true });
        expect([json.exitCode, json.stderr, writes]).toEqual([0, "", []]);
    });

    it("says after its last line that they are still there", async () => {
        pages = [["a.txt"]];
        const res = await trash("empty", "--force");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, `Permanently deleted 1 item.\n${NOTE}\n`, ""]);
    });

    it("--json has the field", async () => {
        pages = [["a.txt"]];
        const res = await trash("empty", "--force", "--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: true, purged: 1, kept: 0, put_back: 0, remaining: 0, failures: [], locked_items_hidden: true });
    });

    it("goes by the trash as it is afterwards", async () => {
        pages = [["a.txt"]];
        let read = 0;
        listing = () => { if (++read > 1) hidden = []; };
        expect((await trash("empty", "--force")).stdout).toBe("Permanently deleted 1 item.\n");
    });

    it("goes by the first look when there is no second one", async () => {
        pages = [["a.txt"]];
        let read = 0;
        listing = () => { if (++read > 1) return Response.json({ ok: false, error: "This key does not work from here" }, { status: 403 }); };
        expect((await trash("empty", "--force")).stdout).toBe(`Permanently deleted 1 item.\nWe could not check what is still in the trash.\n${NOTE}\n`);
    });
});

describe("trash restore when items of a locked folder are left out", () => {
    it("says why it may not find an item", async () => {
        const res = await trash("restore", "file_secret");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "Restored 0 items.\n", `Failed: file_secret: not found in trash. ${NOTE}\n`]);
    });
});

describe("a trash that leaves nothing out", () => {
    beforeEach(() => { hidden = []; });

    it("is told as it always was", async () => {
        expect((await trash("list")).stdout).toBe("Trash is empty.\n");
        expect((await trash("empty")).stdout).toBe("Trash is already empty.\n");
        expect((await trash("restore", "file_x")).stderr).toBe("Failed: file_x: not found in trash\n");
        expect(JSON.parse((await trash("list", "--json")).stdout)).toEqual({ ok: true, files: [], folders: [] });
        pages = [["a.txt"]];
        expect((await trash("list")).stdout.trimEnd().split("\n").length).toBe(3);
        expect((await trash("empty", "--force")).stdout).toBe("Permanently deleted 1 item.\n");
    });
});
