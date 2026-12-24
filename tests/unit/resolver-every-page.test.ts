/**
 * Looking up a name in a folder that has more files than one listing page, when
 * the listing does not know the search for a name. Then a name is only unique,
 * and a glob only complete, once every page has been read. These run the real
 * CLI against a local API that pages like the server does.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

interface FileRow { id: string; name: string; folder_id: string | null; hidden?: boolean }
interface FolderRow { id: string; name: string; parent_id: string | null }

/**
 * How the listing pages. "cursor" is today's server, "number" one that does
 * not know the cursor, "bare" one that says nothing about pages.
 */
type Paging = "cursor" | "number" | "bare" | "stuck-cursor" | "stuck-number" | "forgets-cursor";
let paging: Paging = "cursor";
let files: FileRow[] = [];
/** What is in the trash, in the order the trash lists it. It has no cursor. */
let trashed: FileRow[] = [];
let folders: FolderRow[] = [];
let listings: URLSearchParams[] = [];
/** Everything that is not a read, as "METHOD path body". */
let writes: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let home: string;

const byName = (a: FileRow, b: FileRow) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function listing(q: URLSearchParams): Response {
    listings.push(q);
    const size = Math.min(500, Math.max(10, Number(q.get("per_page") ?? 100)));
    const page = Math.max(1, Number(q.get("page") ?? 1));
    const sorted = q.get("sort") === "name" && q.get("dir") === "asc";
    const inTrash = q.get("deleted") === "1";
    const rows = inTrash ? trashed : files.filter(f => f.folder_id === (q.get("folder_id") || null));
    if (sorted) rows.sort(byName);
    // Rows hidden from this member are dropped after the page was cut.
    const out = (cut: FileRow[], pagination?: Record<string, unknown>) =>
        Response.json({ ok: true, folders: [], files: cut.filter(f => !f.hidden).map(({ id, name }) => ({ id, name })), ...(pagination ? { pagination } : {}) });
    const total = { page, per_page: size, total_files: rows.length, total_pages: Math.max(1, Math.ceil(rows.length / size)) };
    const keyset = q.has("cursor") && sorted && (paging === "cursor" || paging === "stuck-cursor" || (paging === "forgets-cursor" && listings.length === 1));
    if (keyset) {
        const cursor = paging === "stuck-cursor" ? "" : q.get("cursor")!;
        const after = cursor ? JSON.parse(atob(cursor)) as [string, string] : null;
        const cut = rows.filter(f => !after || f.name > after[0] || (f.name === after[0] && f.id > after[1])).slice(0, size);
        const last = cut.length === size ? cut[cut.length - 1] : null;
        return out(cut, { ...total, next_cursor: last ? btoa(JSON.stringify([last.name, last.id])) : null });
    }
    const start = paging === "stuck-number" ? 0 : (page - 1) * size;
    return out(rows.slice(start, start + size), paging === "bare" ? undefined : total);
}

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "dosya-pages-"));
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const path = url.pathname;
            if (req.method !== "GET") {
                const body = await req.text();
                writes.push(`${req.method} ${path}${body ? ` ${body}` : ""}`);
                if (path.endsWith("/batch-delete")) {
                    const ids = (JSON.parse(body) as { file_ids: string[] }).file_ids;
                    return Response.json({ ok: true, deleted: ids.length, deleted_ids: ids });
                }
                if (path.endsWith("/share-email")) return Response.json({ ok: true, share_url: "https://dosya.dev/s/e", access_mode: "public" }, { status: 201 });
                return Response.json({ ok: true, permanent: false, name: "copy", file_id: "file_copy", link: { id: "sl_1", url: "https://dosya.dev/s/t", expires_at: null } });
            }
            if (path === "/api/files") return listing(url.searchParams);
            if (path === "/api/folders/tree") return Response.json({ ok: true, folders });
            const file = files.find(f => path === `/api/files/${f.id}`);
            if (file) return Response.json({ ok: true, file: { ...file, size_bytes: 1, current_version: 1, lock_mode: "none", created_at: 1, updated_at: 1 } });
            if (/^\/api\/files\/[^/]+\/versions$/.test(path)) return Response.json({ ok: true, file_name: path.split("/")[3], current_version: 1, versions: [] });
            return Response.json({ ok: false, error: `unhandled ${req.method} ${path}` }, { status: 404 });
        },
    });
});
afterAll(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
    paging = "cursor";
    folders = [{ id: "fld_big", name: "big", parent_id: null }];
    files = [];
    trashed = [];
    listings = [];
    writes = [];
});

const dosya = (...args: string[]) => runCli(args, { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

/** `count` files that sort before every other name used here. */
const fillers = (count: number, folder: string | null = "fld_big"): FileRow[] =>
    Array.from({ length: count }, (_, i) => ({ id: `file_f${String(i).padStart(5, "0")}`, name: `a${String(i).padStart(5, "0")}.log`, folder_id: folder }));
const inBig = (id: string, name: string): FileRow => ({ id, name, folder_id: "fld_big" });
const AMBIGUOUS = 'error: "big/report.pdf" is ambiguous - matches file ids: file_r1, file_r2. Use an id.\n';

describe("two files with one name", () => {
    for (const mode of ["cursor", "number", "bare", "forgets-cursor"] as Paging[]) {
        for (const [where, before] of [["one page", 3], ["different pages", 499]] as const) {
            it(`are refused when they are on ${where} (${mode})`, async () => {
                paging = mode;
                files = [...fillers(before), inBig("file_r1", "report.pdf"), inBig("file_r2", "report.pdf")];
                for (const line of [["rm", "ws_t:big/report.pdf"], ["rm", "ws_t:big/report.pdf", "--permanent", "--force"], ["share", "ws_t:big/report.pdf"], ["mv", "ws_t:big/report.pdf", "final.pdf"]]) {
                    listings = [];
                    const res = await dosya(...line);
                    expect({ line, code: res.exitCode, said: res.stderr }).toEqual({ line, code: 1, said: AMBIGUOUS });
                }
                expect(writes).toEqual([]);
            });
        }
    }

    it("the commands that only read refuse as well", async () => {
        files = [...fillers(499), inBig("file_r1", "report.pdf"), inBig("file_r2", "report.pdf")];
        for (const line of [["info", "ws_t:big/report.pdf"], ["versions", "ws_t:big/report.pdf"], ["download", "ws_t:big/report.pdf", "-o", home]]) {
            const res = await dosya(...line);
            expect({ line, code: res.exitCode, said: res.stderr }).toEqual({ line, code: 1, said: AMBIGUOUS });
        }
    });
});

describe("a file past the first page", () => {
    for (const mode of ["cursor", "number", "bare"] as Paging[]) {
        it(`is found by its name (${mode})`, async () => {
            paging = mode;
            files = [...fillers(1200), inBig("file_z", "z.pdf")];
            const res = await dosya("rm", "ws_t:big/z.pdf");
            expect(res.exitCode).toBe(0);
            expect(writes).toEqual(["DELETE /api/files/file_z"]);
        });

        it(`is in a glob (${mode})`, async () => {
            paging = mode;
            files = [...fillers(1100), inBig("file_z", "z.pdf")];
            const res = await dosya("rm", "ws_t:big/*.log", "--json");
            expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, deleted: 1100 });
            const sent = writes.flatMap(w => (JSON.parse(w.slice(w.indexOf("{"))) as { file_ids: string[] }).file_ids);
            expect(new Set(sent).size).toBe(1100);
            expect(sent).not.toContain("file_z");
        });
    }

    it("is found in the workspace root", async () => {
        files = [...fillers(700, null), { id: "file_z", name: "z.pdf", folder_id: null }];
        expect((await dosya("share", "z.pdf", "-w", "ws_t")).exitCode).toBe(0);
        expect(writes).toEqual(["POST /api/files/file_z/share {}"]);
    });

    it("is found behind pages whose files are all hidden from this member", async () => {
        files = [...fillers(1000).map(f => ({ ...f, hidden: true })), inBig("file_z", "z.pdf")];
        for (const mode of ["cursor", "number"] as Paging[]) {
            paging = mode;
            expect((await dosya("info", "ws_t:big/z.pdf", "--json")).exitCode).toBe(0);
        }
    });
});

describe("a listing that cannot be read to its end", () => {
    for (const mode of ["stuck-cursor", "stuck-number"] as Paging[]) {
        it(`proves nothing about a name, so nothing is touched (${mode})`, async () => {
            paging = mode;
            files = [...fillers(1200), inBig("file_z", "z.pdf")];
            const res = await dosya("rm", "ws_t:big/a00001.log");
            expect(res.exitCode).toBe(1);
            expect(res.stderr).toContain("could not read the whole list of files");
            expect(writes).toEqual([]);
            expect(listings.length).toBeLessThan(5);
        });
    }
});

describe("a name in the trash", () => {
    it("is found behind a page whose files are all hidden from this member", async () => {
        trashed = [...fillers(500), ...fillers(500).map(f => ({ ...f, id: `${f.id}h`, hidden: true })), inBig("file_z", "z.pdf")];
        const res = await dosya("trash", "restore", "z.pdf", "-w", "ws_t");
        expect({ code: res.exitCode, said: res.stderr }).toEqual({ code: 0, said: "" });
        expect(writes).toEqual(["PUT /api/files/file_z"]);
    });
});

describe("an ordinary folder", () => {
    it("costs one listing, however many of its files are named", async () => {
        files = [inBig("file_a", "a.txt"), inBig("file_b", "b.txt"), inBig("file_c", "c.txt")];
        for (const mode of ["cursor", "number", "bare"] as Paging[]) {
            paging = mode;
            listings = [];
            writes = [];
            expect((await dosya("rm", "ws_t:big/a.txt", "ws_t:big/b.txt", "ws_t:big/c.txt")).exitCode).toBe(0);
            expect(listings.length).toBe(1);
            expect(writes).toEqual(['POST /api/files/batch-delete {"workspace_id":"ws_t","file_ids":["file_a","file_b","file_c"]}']);
        }
    });

    it("an exact page of files is not one page too few or too many", async () => {
        files = fillers(500);
        expect((await dosya("rm", "ws_t:big/a00499.log")).exitCode).toBe(0);
        expect(writes).toEqual(["DELETE /api/files/file_f00499"]);
        expect((await dosya("rm", "ws_t:big/none.log")).stderr).toBe('error: No such file or folder: "big/none.log" in workspace ws_t.\n');
    });

    it("ids need no listing", async () => {
        files = [inBig("file_a", "a.txt")];
        expect((await dosya("rm", "file_a")).exitCode).toBe(0);
        expect(listings).toEqual([]);
    });
});

describe("two folders with one path", () => {
    beforeEach(() => {
        folders = [
            { id: "fld_d1", name: "docs", parent_id: null },
            { id: "fld_d2", name: "docs", parent_id: null },
            { id: "fld_s1", name: "only-in-1", parent_id: "fld_d1" },
            { id: "fld_x", name: "inbox", parent_id: null },
        ];
        files = [{ id: "file_1", name: "a.pdf", folder_id: "fld_d1" }, { id: "file_2", name: "a.pdf", folder_id: "fld_d2" }, { id: "file_3", name: "b.pdf", folder_id: "fld_s1" }];
    });

    it("are refused with their ids, as a target, a destination and on the way to a file", async () => {
        const said = 'error: "docs" is ambiguous - matches folder ids: fld_d1, fld_d2. Use an id.\n';
        for (const line of [["rm", "ws_t:docs", "--force"], ["rm", "ws_t:docs/a.pdf"], ["rm", "ws_t:docs/*.pdf"], ["share", "ws_t:docs"], ["mv", "file_9", "ws_t:docs"], ["cp", "file_9", "ws_t:docs"], ["sync", "add", home, "ws_t:docs"], ["download", "-r", "ws_t:docs", "-o", home]]) {
            const res = await dosya(...line);
            expect({ line, code: res.exitCode, said: res.stderr }).toEqual({ line, code: 1, said });
        }
        expect(writes).toEqual([]);
    });

    it("a path that exists in only one of them is not a guess", async () => {
        expect((await dosya("rm", "ws_t:docs/only-in-1/b.pdf")).exitCode).toBe(0);
        expect(writes).toEqual(["DELETE /api/files/file_3"]);
    });

    it("the whole tree still shows both", async () => {
        const res = await dosya("tree", "-w", "ws_t", "--json");
        expect(res.exitCode).toBe(0);
        expect((JSON.parse(res.stdout) as { id: string }[]).map(f => f.id).sort()).toEqual(["fld_d1", "fld_d2", "fld_x"]);
    });
});

describe("a file and a folder with one name", () => {
    beforeEach(() => {
        folders = [{ id: "fld_n", name: "notes", parent_id: null }, { id: "fld_x", name: "inbox", parent_id: null }];
        files = [{ id: "file_n", name: "notes", folder_id: null }, { id: "file_o", name: "other", folder_id: null }];
    });

    it("a command that takes both does not pick one", async () => {
        const said = 'error: "notes" is ambiguous - matches file id: file_n and folder id: fld_n. Use an id.\n';
        for (const line of [["rm", "ws_t:notes", "--force"], ["rm", "ws_t:other", "ws_t:notes", "--force"], ["share", "ws_t:notes"], ["share", "email", "ws_t:notes", "--email", "a@b.com"], ["mv", "ws_t:notes", "ws_t:inbox"], ["mv", "ws_t:notes", "renamed"], ["star", "ws_t:notes"], ["unstar", "ws_t:notes"]]) {
            const res = await dosya(...line);
            expect({ line, code: res.exitCode, said: res.stderr }).toEqual({ line, code: 1, said });
        }
        expect(writes).toEqual([]);
    });

    it("a command that takes one kind takes that kind", async () => {
        expect(JSON.parse((await dosya("info", "ws_t:notes", "--json")).stdout).id).toBe("file_n");
        expect(JSON.parse((await dosya("versions", "ws_t:notes", "--json")).stdout).file_name).toBe("file_n");
        expect((await dosya("cp", "ws_t:notes", "ws_t:inbox")).exitCode).toBe(0);
        expect((await dosya("share", "bundle", "ws_t:notes", "ws_t:other")).exitCode).toBe(0);
        // The folder is the destination, whatever file has its name.
        expect((await dosya("mv", "ws_t:other", "ws_t:notes")).exitCode).toBe(0);
        expect(writes).toEqual([
            'POST /api/files/file_n/copy {"folder_id":"fld_x"}',
            'POST /api/files/share-bundle {"file_ids":["file_n","file_o"]}',
            'PUT /api/files/file_o/move {"folder_id":"fld_n"}',
        ]);
    });

    it("a glob means both", async () => {
        const res = await dosya("rm", "ws_t:note*", "--force", "--json");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, deleted: 2 });
        expect(writes).toEqual(["DELETE /api/files/file_n", "DELETE /api/folders/fld_n"]);
    });
});

describe("the size of a bundle", () => {
    it("is counted after the names are looked up", async () => {
        files = fillers(101);
        const many = await dosya("share", "bundle", "ws_t:big/*.log");
        expect(many.exitCode).toBe(2);
        expect(many.stderr).toContain("Maximum 100 files per share link");
        expect(writes).toEqual([]);
    });
});
