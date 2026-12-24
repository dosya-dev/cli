// Where `dosya mv` and `dosya cp` put an item. The API finds the workspace from
// the item and reads "no folder" as the root of that one, so the root of any
// other workspace has to be refused here. The local API answers like the real
// routes: a move that changes nothing is refused, and so is a foreign folder.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

interface Item { id: string; name: string; parent: string | null; ws: string }

let server: ReturnType<typeof Bun.serve>;
let files: Item[] = [];
let folders: Item[] = [];
let requests: string[] = [];
/** Answers in place of the next moves; "lost" = done, and the answer never arrives. */
let trouble: ("lost" | "locked" | "older")[] = [];

const item = (id: string) => [...files, ...folders].find(i => i.id === id)!;
const where = (id: string) => `${item(id).ws}:${item(id).parent ?? ""}/${item(id).name}`;
const writes = () => requests.filter(r => !r.startsWith("GET "));

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            requests.push(`${req.method} ${url.pathname}`);
            const ws = url.searchParams.get("workspace_id");
            const no = (status: number, error: string, more = {}) => Response.json({ ok: false, error, ...more }, { status });

            if (url.pathname === "/api/folders/tree" && ws !== "ws_Shut") {
                return Response.json({ ok: true, folders: folders.filter(f => f.ws === ws).map(f => ({ id: f.id, name: f.name, parent_id: f.parent })) });
            }
            if (url.pathname === "/api/files") {
                const rows = files.filter(f => f.ws === ws && f.parent === url.searchParams.get("folder_id"));
                return Response.json({
                    ok: true, files: rows.map(f => ({ id: f.id, name: f.name })), folders: [],
                    pagination: { page: 1, total_pages: 1, total_files: rows.length, next_cursor: null },
                });
            }
            const [, kind, id, action] = /^\/api\/(files|folders)\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
            if (ws === "ws_Shut") return no(403, "Access denied");
            const it = (kind === "files" ? files : folders).find(i => i.id === id);
            if (!it) return no(404, kind === "files" ? "File not found" : "Folder not found");
            if (!action) {
                const row = { id: it.id, name: it.name, workspace_id: it.ws };
                return Response.json({ ok: true, file: row, folder: row });
            }
            const body = await req.json() as { folder_id?: string | null; parent_id?: string | null; name?: string };
            if (action === "rename") {
                it.name = body.name!;
                return Response.json({ ok: true, name: it.name });
            }
            const target = body.folder_id ?? body.parent_id ?? null;
            if (target && !folders.some(f => f.id === target && f.ws === it.ws)) return no(404, "Target folder not found");
            if (action === "copy") {
                files.push({ ...it, id: "file_Copy", parent: target });
                return Response.json({ ok: true, file_id: "file_Copy", name: it.name });
            }
            const now = trouble.shift();
            if (now === "locked") {
                return Response.json({ error: "backup_locked", message: "This backup is locked until 2027-01-01T00:00:00.000Z to protect it from deletion.", backup_id: "b", locked_until: 1 }, { status: 423 });
            }
            if (it.parent === target) {
                const said = kind === "files" ? "File is already in this folder" : "Folder is already here";
                return no(400, said, now === "older" ? {} : { error_code: "same_place" });
            }
            it.parent = target;
            if (now === "lost") return no(502, "Bad gateway");
            return Response.json({ ok: true });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    requests = [];
    trouble = [];
    files = [
        { id: "file_Rep", name: "report.pdf", parent: "fld_Clients", ws: "ws_A" },
        { id: "file_Sum", name: "summary.pdf", parent: "fld_Clients", ws: "ws_A" },
        { id: "file_Top", name: "top.pdf", parent: null, ws: "ws_A" },
        { id: "file_Far", name: "far.pdf", parent: "fld_Inbox", ws: "ws_B" },
    ];
    folders = [
        { id: "fld_Clients", name: "clients", parent: null, ws: "ws_A" },
        { id: "fld_Old", name: "old", parent: "fld_Clients", ws: "ws_A" },
        { id: "fld_Archive", name: "archive", parent: null, ws: "ws_A" },
        { id: "fld_Inbox", name: "inbox", parent: null, ws: "ws_B" },
    ];
});

const dosya = (...args: string[]) => runCli(args, {
    DOSYA_API_BASE: `http://127.0.0.1:${server.port}`, DOSYA_API_KEY: "dos_test", DOSYA_NO_UPDATE_CHECK: "1",
});

describe("the root of another workspace", () => {
    const cases: [string, string[], string][] = [
        ["a file by its path", ["mv", "ws_A:clients/report.pdf", "ws_B:"], "This file is in another workspace (ws_A)"],
        ["a file by its id", ["mv", "file_Rep", "ws_B:"], "This file is in another workspace (ws_A)"],
        ["a file by its id, with -w", ["mv", "file_Rep", "/", "-w", "ws_B"], "This file is in another workspace (ws_A)"],
        ["a folder by its path", ["mv", "ws_A:clients/old", "ws_B:"], "This folder is in another workspace (ws_A)"],
        ["a folder by its id", ["mv", "fld_Old", "ws_B:"], "This folder is in another workspace (ws_A)"],
        ["a pattern", ["mv", "ws_A:clients/*.pdf", "ws_B:"], "This file is in another workspace (ws_A)"],
        ["a copy by path", ["cp", "ws_A:clients/report.pdf", "ws_B:"], "This file is in another workspace (ws_A)"],
        ["a copy by id", ["cp", "file_Rep", "ws_B:"], "This file is in another workspace (ws_A)"],
        ["a whole workspace", ["mv", "ws_A:", "ws_B:"], "This is the whole workspace ws_A"],
    ];
    for (const [name, args, says] of cases) {
        it(`refuses ${name} and sends nothing`, async () => {
            const before = files.map(f => where(f.id));
            const res = await dosya(...args);
            expect(writes()).toEqual([]);
            expect(res.exitCode).toBe(1);
            expect(res.stderr).toContain(says);
            expect(files.map(f => where(f.id))).toEqual(before);
        });
    }

    it("a foreign item fails alone, the others move", async () => {
        const res = await dosya("mv", "file_Far", "file_Rep", "ws_A:clients/summary.pdf", "ws_A:", "--json");
        expect([where("file_Far"), where("file_Rep"), where("file_Sum")]).toEqual(["ws_B:fld_Inbox/far.pdf", "ws_A:/report.pdf", "ws_A:/summary.pdf"]);
        expect(res.exitCode).toBe(1);
        const said = JSON.parse(res.stdout);
        expect(said).toMatchObject({ ok: false, moved: 2 });
        expect(said.failures).toHaveLength(1);
        expect(said.failures[0].target).toBe("file_Far");
    });

    it("its own workspace's root still works, by path and by id, for mv and cp", async () => {
        expect((await dosya("mv", "ws_A:clients/report.pdf", "ws_A:")).exitCode).toBe(0);
        expect(where("file_Rep")).toBe("ws_A:/report.pdf");
        // Nothing more is asked than what the paths need.
        expect(requests).toEqual(["GET /api/folders/tree", "GET /api/files", "PUT /api/files/file_Rep/move"]);
        expect((await dosya("mv", "fld_Old", "ws_A:")).exitCode).toBe(0);
        expect(where("fld_Old")).toBe("ws_A:/old");
        expect((await dosya("cp", "file_Sum", "ws_A:")).exitCode).toBe(0);
        expect(where("file_Copy")).toBe("ws_A:/summary.pdf");
    });
});

describe("one source and the name of a folder", () => {
    it("moves into the folder at the top of the workspace", async () => {
        const res = await dosya("mv", "clients/report.pdf", "archive", "-w", "ws_A");
        expect(where("file_Rep")).toBe("ws_A:fld_Archive/report.pdf");
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Moved 1 item(s) into archive/.");
        const json = await dosya("mv", "clients/old", "archive", "-w", "ws_A", "--json");
        expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, action: "move", moved: 1, dest: "fld_Archive" });
        expect(where("fld_Old")).toBe("ws_A:fld_Archive/old");
    });

    it("works for an id when the workspace is known, and only for an item in it", async () => {
        expect((await dosya("mv", "file_Rep", "archive", "-w", "ws_A")).exitCode).toBe(0);
        expect(where("file_Rep")).toBe("ws_A:fld_Archive/report.pdf");
        expect((await dosya("mv", "file_Far", "archive", "-w", "ws_A")).exitCode).toBe(0);
        expect(where("file_Far")).toBe("ws_B:fld_Inbox/archive");
    });

    it("renames when there is no such folder, as before", async () => {
        const res = await dosya("mv", "clients/report.pdf", "final.pdf", "-w", "ws_A");
        expect(res.stdout).toContain("Renamed to final.pdf");
        expect(where("file_Rep")).toBe("ws_A:fld_Clients/final.pdf");
        // A folder with that name further down is not meant.
        await dosya("mv", "clients/summary.pdf", "old", "-w", "ws_A");
        expect(where("file_Sum")).toBe("ws_A:fld_Clients/old");
    });

    it("renames an id when no workspace is known, without another request", async () => {
        await dosya("mv", "file_Rep", "archive");
        expect(where("file_Rep")).toBe("ws_A:fld_Clients/archive");
        expect(requests).toEqual(["PUT /api/files/file_Rep/rename"]);
    });

    it("renames an id also when the workspace in use is closed to this key", async () => {
        const res = await dosya("mv", "file_Rep", "final.pdf", "-w", "ws_Shut");
        expect(res.exitCode).toBe(0);
        expect(where("file_Rep")).toBe("ws_A:fld_Clients/final.pdf");
    });

    it("refuses a whole workspace as the source", async () => {
        const res = await dosya("mv", "ws_A:", "archive");
        expect(writes()).toEqual([]);
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("This is the whole workspace ws_A");
    });

    it("does not put a folder into itself", async () => {
        const res = await dosya("mv", "archive", "archive", "-w", "ws_A");
        expect(res.exitCode).toBe(0);
        expect(requests).toContain("PUT /api/folders/fld_Archive/rename");
    });

    it("asks for an id when two folders have the name", async () => {
        folders.push({ id: "fld_Archive2", name: "archive", parent: null, ws: "ws_A" });
        const res = await dosya("mv", "clients/report.pdf", "archive", "-w", "ws_A");
        expect(writes()).toEqual([]);
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("ambiguous");
    });

    it("the help says so", async () => {
        expect((await dosya("mv", "--help")).stdout).toMatch(/name of a folder at the top/);
        for (const command of ["mv", "cp"]) expect((await dosya(command, "--help")).stdout).toMatch(/same\s+workspace/);
    });
});

describe("a move whose answer was lost", () => {
    it("counts as moved when the repeat finds the item there", async () => {
        trouble = ["lost"];
        const res = await dosya("mv", "file_Rep", "fld_Old", "--json");
        expect(where("file_Rep")).toBe("ws_A:fld_Old/report.pdf");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, moved: 1, failures: [] });
        expect(res.exitCode).toBe(0);
    });

    it("also for a folder, and with a server that sends no code", async () => {
        trouble = ["lost", "older"];
        expect((await dosya("mv", "fld_Old", "fld_Archive")).exitCode).toBe(0);
        expect(where("fld_Old")).toBe("ws_A:fld_Archive/old");
    });

    it("without a repeat, an item that was there already is still refused", async () => {
        const res = await dosya("mv", "file_Rep", "fld_Clients");
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("File is already in this folder");
    });
});

describe("an answer with a code and a sentence", () => {
    it("shows the sentence, and keeps the code for scripts", async () => {
        trouble = ["locked"];
        const res = await dosya("mv", "file_Rep", "fld_Old");
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("This backup is locked until 2027");
        expect(res.stderr).not.toContain("backup_locked");
        trouble = ["locked"];
        const json = JSON.parse((await dosya("mv", "file_Rep", "fld_Old", "--json")).stdout);
        expect(json.failures[0].error).toContain("This backup is locked until 2027");
        expect(json.code).toBe("backup_locked");
    });
});
