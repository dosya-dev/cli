/**
 * Looking up a name in a folder of many pages. One page cannot show that a
 * name is there once, or not at all, and reading all of them takes long in a
 * big folder. So the server is asked for the files whose name contains it, and
 * the whole folder is read only when that is no cheaper or proves nothing.
 */
import { describe, it, expect, beforeEach, setDefaultTimeout } from "bun:test";
import type { DosyaClient } from "../../src/client";
import { ApiError, AuthError, MaintenanceError } from "../../src/errors";
import { Resolver } from "../../src/resolver";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

interface FileRow { id: string; name: string }

/**
 * What the server's `q` does. "letters" is today's: any letter, whatever its
 * case and spelling. "ascii" folds only a to z, so "Überblick" is not found by
 * its own name. "ignored" is a server or proxy that does not know `q`.
 */
let search: "letters" | "ascii" | "ignored" = "letters";
let paging: "cursor" | "number" = "cursor";
/** Thrown for a request with `q`, as the client does for a refused one. */
let refusal: Error | null = null;
/** The files of each folder, in name order. */
const files = new Map<string, FileRow[]>();
/** What a search matched, so that the next page of it is not matched again. */
const matched = new Map<string, FileRow[]>();
let folders: { id: string; name: string; parent_id: string | null }[] = [];
/** The query of every GET /api/files. */
let listings: URLSearchParams[] = [];

const fold = (s: string) => (search === "ascii"
    ? s.replace(/[A-Z]/g, c => c.toLowerCase())
    : s.normalize("NFC").replace(/İ/g, "i").toLowerCase());

function matching(folder: string, q: string): FileRow[] {
    const key = `${search}:${folder}:${q}`;
    const known = matched.get(key);
    if (known) return known;
    const wanted = fold(q);
    const rows = (files.get(folder) ?? []).filter(f => fold(f.name).includes(wanted));
    matched.set(key, rows);
    return rows;
}

/** The API, as far as a lookup reads it. */
function answer(url: URL): unknown {
    if (url.pathname === "/api/folders/tree") return { ok: true, folders };
    const params = url.searchParams;
    listings.push(params);
    const folder = params.get("folder_id") ?? "";
    // The route trims and lower-cases it before anything else.
    const q = params.get("q")?.trim().toLowerCase() ?? "";
    if (q && refusal) throw refusal;
    const rows = q && search !== "ignored" ? matching(folder, q) : files.get(folder) ?? [];
    const size = Number(params.get("per_page"));
    const page = Number(params.get("page") ?? 1);
    const pagination = { page, per_page: size, total_files: rows.length, total_pages: Math.max(1, Math.ceil(rows.length / size)) };
    if (paging === "number" || !params.has("cursor")) return { ok: true, files: rows.slice((page - 1) * size, page * size), pagination };
    const from = Number(params.get("cursor") || 0);
    const cut = rows.slice(from, from + size);
    return { ok: true, files: cut, pagination: { ...pagination, next_cursor: cut.length === size ? String(from + size) : null } };
}

const client = { get: async (path: string) => answer(new URL(path, "http://api.test")) } as unknown as DosyaClient;

const byName = (a: FileRow, b: FileRow) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const img = (i: number) => `IMG_${String(i).padStart(6, "0")}.jpg`;
/** 100 pages, in name order. */
const PHOTOS: FileRow[] = Array.from({ length: 50_000 }, (_, i) => ({ id: `file_p${i}`, name: img(i) }));

/** Put these names between the photos. Their ids are file_0, file_1 and so on. */
function fill(folder: string, names: string[], photos = PHOTOS): void {
    const own = names.map((name, i) => ({ id: `file_${i}`, name })).sort(byName);
    const rows: FileRow[] = [];
    let next = 0;
    for (const p of photos) {
        while (next < own.length && own[next].name < p.name) rows.push(own[next++]);
        rows.push(p);
    }
    files.set(folder, [...rows, ...own.slice(next)]);
    matched.clear();
}

beforeEach(() => {
    search = "letters";
    paging = "cursor";
    refusal = null;
    folders = [{ id: "fld_big", name: "big", parent_id: null }, { id: "fld_sub", name: "sub", parent_id: "fld_big" }];
    files.clear();
    fill("fld_big", []);
    listings = [];
});

/** What looking up one name in the big folder says, and how many listings it took. */
async function look(name: string): Promise<{ got: string; listings: number }> {
    listings = [];
    const got = await new Resolver(client).resolve(`ws_t:big/${name}`, { eitherKind: true }).then(r => r.id, (e: Error) => e.message);
    return { got, listings: listings.length };
}
const missing = (name: string) => `No such file or folder: "big/${name}" in workspace ws_t.`;
const ambiguous = (name: string, ids: string) => `"big/${name}" is ambiguous - matches ${ids}. Use an id.`;

describe("one name in a folder of 100 pages", () => {
    it("is found with two listings, wherever it is", async () => {
        for (const i of [0, 24_999, 49_999]) expect(await look(img(i))).toEqual({ got: `file_p${i}`, listings: 2 });
    });

    it("is known not to be there with two listings", async () => {
        expect(await look("IMG_050000.jpg")).toEqual({ got: missing("IMG_050000.jpg"), listings: 2 });
    });

    it("can be the name of a folder", async () => {
        expect(await look("sub")).toEqual({ got: "fld_sub", listings: 2 });
        fill("fld_big", ["sub"]);
        expect(await look("sub")).toEqual({ got: ambiguous("sub", "file id: file_0 and folder id: fld_sub"), listings: 2 });
    });

    it("is refused when two files have it", async () => {
        fill("fld_big", ["report.pdf", "report.pdf"]);
        expect(await look("report.pdf")).toEqual({ got: ambiguous("report.pdf", "file ids: file_0, file_1"), listings: 2 });
    });

    it("is looked up the same way in the workspace root, and by page number", async () => {
        fill("", ["z.pdf"]);
        for (const mode of ["cursor", "number"] as const) {
            paging = mode;
            listings = [];
            expect((await new Resolver(client).resolve("z.pdf", { workspace: "ws_t" })).id).toBe("file_0");
            expect(listings.length).toBe(2);
        }
    });

    it("takes a command no more than that", async () => {
        const seen: string[] = [];
        const server = Bun.serve({
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                seen.push(`${req.method} ${url.pathname}`);
                return Response.json(req.method === "GET" ? answer(url) : { ok: true });
            },
        });
        try {
            const res = await runCli(["rm", `ws_t:big/${img(49_999)}`], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
            expect({ code: res.exitCode, said: res.stderr }).toEqual({ code: 0, said: "" });
            expect(seen).toEqual(["GET /api/folders/tree", "GET /api/files", "GET /api/files", "DELETE /api/files/file_p49999"]);
        } finally {
            server.stop(true);
        }
    });
});

describe("a name that is like others", () => {
    const like: [string, string[]][] = [
        ["100%_done.txt", ["1000_done.txt", "100%xdone.txt", "x100%_done.txt"]],
        ["a_b.txt", ["axb.txt", "a_b.txt.bak"]],
        [`it's "final".pdf`, ["its final.pdf", `it''s "final".pdf`]],
        ["back\\slash.txt", ["backslash.txt", "back\\\\slash.txt"]],
        ["-rf.txt", ["rf.txt", "--rf.txt"]],
        ["a+b & c=d #1 [x].txt", ["a b & c=d #1 [x].txt"]],
        [" leading.txt", ["leading.txt", "  leading.txt"]],
        ["trailing.txt ", ["trailing.txt", "trailing.txt  "]],
        ["Report.PDF", ["report.pdf", "REPORT.PDF"]],
        ["résumé.pdf", ["resume.pdf", "Résumé.pdf", "re\u0301sume\u0301.pdf"]],
    ];
    for (const [name, others] of like) {
        it(`${JSON.stringify(name)} is only the file with exactly that name`, async () => {
            fill("fld_big", [name, ...others]);
            expect(await look(name)).toEqual({ got: "file_0", listings: 2 });
            fill("fld_big", others);
            expect(await look(name)).toEqual({ got: missing(name), listings: 2 });
            fill("fld_big", [name, ...others, name]);
            expect(await look(name)).toEqual({ got: ambiguous(name, `file ids: file_0, file_${others.length + 1}`), listings: 2 });
        });
    }
});

describe("a name with other letters than a to z", () => {
    const names = [
        "Überblick.docx", "u\u0308berblick.docx", "U\u0308BERBLICK.docx", "İstanbul.jpg", "Işık Raporu.txt", "Straße.txt", "ΣΟΦΟΣ (1).txt",
        "Отчёт.pdf", "МОСКВА.jpg", "МОСКВА", "日本語.jpg", "年度報告書", "مجلد", "हिन्दी.jpg", "한국어", "😀.jpg", "\u00a0nbsp.txt",
    ];

    it("is found, or refused when two files have it, with a handful of listings", async () => {
        for (const name of names) {
            fill("fld_big", [name]);
            expect({ name, got: (await look(name)).got }).toEqual({ name, got: "file_0" });
            expect(listings.length).toBeLessThanOrEqual(3);
            fill("fld_big", [name, name]);
            expect({ name, got: (await look(name)).got }).toEqual({ name, got: ambiguous(name, "file ids: file_0, file_1") });
            expect(listings.length).toBeLessThanOrEqual(3);
        }
    });

    it("is not called missing because the search does not know its capitals", async () => {
        search = "ascii";
        for (const name of names) {
            fill("fld_big", [name]);
            expect({ name, got: (await look(name)).got }).toEqual({ name, got: "file_0" });
            fill("fld_big", [name, name]);
            expect({ name, got: (await look(name)).got }).toEqual({ name, got: ambiguous(name, "file ids: file_0, file_1") });
        }
    });

    it("is known not to be there with a handful of listings when a part of it is certain to be found", async () => {
        for (const mode of ["letters", "ascii"] as const) {
            search = mode;
            for (const name of ["Überblick.docx", "İstanbul.jpg", "Отчёт.pdf", "日本語.jpg", "年度報告書", "مجلد", "한국어"]) {
                expect({ name, got: (await look(name)).got }).toEqual({ name, got: missing(name) });
                expect(listings.length).toBeLessThanOrEqual(3);
            }
        }
    });

    it("is looked for in the whole folder when no part of it is", async () => {
        search = "ascii";
        folders.push({ id: "fld_m", name: "МОСКВА", parent_id: "fld_big" });
        expect((await look("МОСКВА")).got).toBe("fld_m");
        fill("fld_big", ["МОСКВА"]);
        expect((await look("МОСКВА")).got).toBe(ambiguous("МОСКВА", "file id: file_0 and folder id: fld_m"));
    });
});

describe("a name that many others contain", () => {
    it("is looked for on every page of the search", async () => {
        // The two sort behind the others, one on each side of the end of a page.
        fill("fld_big", ["s.pdf", "s.pdf", ...Array.from({ length: 2_499 }, (_, i) => `${String(i).padStart(4, "0")} s.pdf`)]);
        for (const mode of ["cursor", "number"] as const) {
            paging = mode;
            expect(await look("s.pdf")).toEqual({ got: ambiguous("s.pdf", "file ids: file_0, file_1"), listings: 7 });
            expect(listings.map(p => p.get("q"))).toEqual([null, ...Array(6).fill("s.pdf")]);
        }
    });

    it("costs one listing more than the whole folder when all of them do", async () => {
        fill("fld_big", [".jpg", ".jpg"]);
        expect(await look(".jpg")).toEqual({ got: ambiguous(".jpg", "file ids: file_0, file_1"), listings: 102 });
    });
});

describe("a server that does not search", () => {
    it("has the whole folder read, whatever the name", async () => {
        search = "ignored";
        for (const mode of ["cursor", "number"] as const) {
            paging = mode;
            fill("fld_big", ["report.pdf", "report.pdf", "Отчёт.pdf"]);
            expect(await look("report.pdf")).toEqual({ got: ambiguous("report.pdf", "file ids: file_0, file_1"), listings: 102 });
            expect(await look("Отчёт.pdf")).toEqual({ got: "file_2", listings: 102 });
            expect(await look("none.pdf")).toEqual({ got: missing("none.pdf"), listings: 102 });
        }
    });

    it("so has one that refuses the search for what the name says", async () => {
        fill("fld_big", [".htaccess"]);
        for (const err of [new AuthError("Request blocked", 403), new ApiError("Bad request", 400)]) {
            refusal = err;
            expect(await look(".htaccess")).toEqual({ got: "file_0", listings: 102 });
        }
    });

    it("but a paused service and a dead key end the lookup", async () => {
        for (const err of [new MaintenanceError("cli", "Back at ten", {}), new AuthError("Authentication failed.", 401)]) {
            refusal = err;
            expect(await look("report.pdf")).toEqual({ got: err.message, listings: 2 });
        }
    });
});

describe("several names in one command", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `ws_t:big/${img(i * 163)}`);
    const found = async (refs: string[]) => (await new Resolver(client).resolveDistinct(refs, {})).targets.length;

    it("hundreds in one folder read it once", async () => {
        expect(await found(names(300))).toBe(300);
        expect(listings.length).toBe(101);
        expect(listings.some(p => p.has("q"))).toBe(false);
    });

    it("a few are looked for one by one, a repeated one once", async () => {
        expect(await found([...names(10), ...names(10)])).toBe(10);
        expect(listings.length).toBe(11);
    });

    it("a pattern next to them reads the folder once", async () => {
        expect(await found([...names(3), "ws_t:big/*99.jpg"])).toBe(503);
        expect(listings.length).toBe(101);
    });

    it("names that many others contain never cost more than twice what reading the folder does", async () => {
        // Each digit is part of ten pages of names, the last one of all of them.
        const short = [...Array.from({ length: 10 }, (_, i) => `${i}.jpg`), ".jpg"];
        fill("fld_big", short);
        expect(await found(short.map(n => `ws_t:big/${n}`))).toBe(11);
        expect(listings.length).toBeLessThanOrEqual(202);
    });

    it("one in each of two folders is one search in each", async () => {
        folders.push({ id: "fld_two", name: "two", parent_id: null });
        fill("fld_two", ["report.pdf"]);
        expect(await found([`ws_t:big/${img(7)}`, "ws_t:two/report.pdf"])).toBe(2);
        expect(listings.length).toBe(4);
    });
});

describe("a folder of a few pages", () => {
    it("never takes more listings than reading it does", async () => {
        // A last page that is full is followed by an empty one.
        for (const [count, most] of [[3, 1], [499, 1], [501, 2], [1_000, 3], [1_001, 3]] as const) {
            fill("fld_big", ["z.pdf"], PHOTOS.slice(0, count - 1));
            expect({ count, got: (await look("z.pdf")).got }).toEqual({ count, got: "file_0" });
            expect(listings.length).toBeLessThanOrEqual(most);
        }
    });
});
