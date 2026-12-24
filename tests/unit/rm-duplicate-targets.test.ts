// `dosya rm` when one target is named twice. The API moves a file or folder to
// the trash on the first DELETE and erases it for good on the second, so
// naming it twice - by id, path, glob or both - used to purge it without
// --permanent. The local API here keeps that state and the same answers.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

type State = "live" | "trashed" | "purged";
interface Item { id: string; name: string; parent: string | null; ws: string; state: State; refuse?: { status: number; error: string } }

let server: ReturnType<typeof Bun.serve>;
let files: Item[] = [];
let folders: Item[] = [];
let requests: string[] = [];

const file = (id: string) => files.find(f => f.id === id)!;
const folder = (id: string) => folders.find(f => f.id === id)!;
const deletes = () => requests.filter(r => r.startsWith("DELETE ")).map(r => r.replace(/\?.*$/, ""));

/** Move a folder and what is live under it to the trash. */
function sweep(id: string): void {
    folder(id).state = "trashed";
    for (const f of files) if (f.parent === id && f.state === "live") f.state = "trashed";
    for (const f of folders) if (f.parent === id && f.state === "live") sweep(f.id);
}
function purge(id: string): void {
    folder(id).state = "purged";
    for (const f of files) if (f.parent === id) f.state = "purged";
    for (const f of folders) if (f.parent === id) purge(f.id);
}

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            requests.push(`${req.method} ${url.pathname}${url.search}`);
            const ws = url.searchParams.get("workspace_id");
            const flag = (name: string) => url.searchParams.get(name) === "1";
            const missing = (what: string) => Response.json({ ok: false, error: `${what} not found` }, { status: 404 });

            if (url.pathname === "/api/folders/tree") {
                return Response.json({ ok: true, folders: folders.filter(f => f.ws === ws && f.state === "live").map(f => ({ id: f.id, name: f.name, parent_id: f.parent })) });
            }
            if (req.method === "GET" && url.pathname === "/api/files") {
                const parent = url.searchParams.get("folder_id");
                const state = flag("deleted") ? "trashed" : "live";
                const rows = files.filter(f => f.ws === ws && f.state === state && (state === "trashed" || f.parent === parent));
                return Response.json({
                    ok: true, files: rows.map(f => ({ id: f.id, name: f.name, size_bytes: 1, deleted_at: 1 })), folders: [],
                    pagination: { page: 1, total_pages: 1, total_files: rows.length, next_cursor: null },
                });
            }
            if (url.pathname === "/api/files/batch-delete") {
                const body = await req.json() as { workspace_id: string; file_ids: string[] };
                if (body.file_ids.length > 500) return Response.json({ ok: false, error: "Max 500 files per request" }, { status: 400 });
                const moved = files.filter(f => f.ws === body.workspace_id && f.state === "live" && body.file_ids.includes(f.id));
                // One that cannot be deleted refuses all of them.
                const no = moved.find(f => f.refuse)?.refuse;
                if (no) return Response.json({ ok: false, error: no.error }, { status: no.status });
                for (const f of moved) f.state = "trashed";
                return Response.json({ ok: true, deleted: moved.length, deleted_ids: moved.map(f => f.id), folders_deleted: 0 });
            }
            const one = /^\/api\/(files|folders)\/([^/]+)$/.exec(url.pathname);
            if (one) {
                const kind = one[1] === "files" ? "File" : "Folder";
                const item = (kind === "File" ? files : folders).find(f => f.id === one[2] && f.state !== "purged");
                if (!item) return missing(kind);
                if (item.refuse) return Response.json({ ok: false, error: item.refuse.error }, { status: item.refuse.status });
                if (req.method === "GET") {
                    if (item.state !== "live" && kind === "Folder") return missing(kind);
                    const row = { id: item.id, name: item.name, workspace_id: item.ws, parent_id: item.parent, folder_id: item.parent };
                    return Response.json({ ok: true, file: row, folder: row });
                }
                if (req.method === "PUT") {
                    if (item.state !== "trashed") return missing(kind);
                    item.state = "live";
                    return Response.json({ ok: true });
                }
                if (item.state === "live") {
                    if (kind === "File") item.state = "trashed"; else sweep(item.id);
                    return Response.json({ ok: true, permanent: false });
                }
                if (flag("trash_only")) return Response.json({ ok: true, already_trashed: true });
                if (kind === "File") item.state = "purged"; else purge(item.id);
                return Response.json({ ok: true, permanent: true });
            }
            // Moves and favourites: the second one of a pair is refused.
            const again = requests.filter(r => r === `${req.method} ${url.pathname}${url.search}`).length > 1;
            if (again) return Response.json({ ok: false, error: "already done" }, { status: 409 });
            return Response.json({ ok: true });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    requests = [];
    files = [
        { id: "file_A", name: "a.txt", parent: null, ws: "ws_t", state: "live" },
        { id: "file_B", name: "b.txt", parent: null, ws: "ws_t", state: "live" },
        { id: "file_In", name: "in.txt", parent: "fld_Docs", ws: "ws_t", state: "live" },
        { id: "file_Deep", name: "deep.txt", parent: "fld_Sub", ws: "ws_t", state: "live" },
        { id: "file_Old", name: "old.txt", parent: null, ws: "ws_t", state: "trashed" },
        { id: "file_Other", name: "other.txt", parent: null, ws: "ws_u", state: "live" },
    ];
    folders = [
        { id: "fld_Docs", name: "docs", parent: null, ws: "ws_t", state: "live" },
        { id: "fld_Sub", name: "sub", parent: "fld_Docs", ws: "ws_t", state: "live" },
        { id: "fld_Old", name: "old", parent: null, ws: "ws_t", state: "trashed" },
    ];
});

const dosya = (...args: string[]) => runCli(args, { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("rm with the same target more than once", () => {
    it("the same id twice moves the file to the trash and keeps it there", async () => {
        const res = await dosya("rm", "file_A", "file_A");
        expect(file("file_A").state).toBe("trashed");
        expect(deletes()).toEqual(["DELETE /api/files/file_A"]);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Deleted 1 item(s)");
        expect(res.stdout).toContain("Skipped 1 repeated target");
    });

    it("an id and a path, or a glob and a name, are one file", async () => {
        const res = await dosya("rm", "ws_t:a.txt", "file_A", "ws_t:*.txt", "ws_t:b.txt", "./a.txt", "-w", "ws_t", "--json");
        expect(files.filter(f => f.state === "purged")).toEqual([]);
        expect([file("file_A").state, file("file_B").state]).toEqual(["trashed", "trashed"]);
        expect(res.exitCode).toBe(0);
        // a.txt four times and b.txt twice
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, deleted: 2, repeats_skipped: 4 });
    });

    it("a path in a known workspace and a bare id without one do not delete twice", async () => {
        const res = await dosya("rm", "ws_t:a.txt", "ws_t:b.txt", "file_A", "file_B");
        expect([file("file_A").state, file("file_B").state]).toEqual(["trashed", "trashed"]);
        expect(res.exitCode).toBe(0);
    });

    it("a folder named twice keeps its files in the trash", async () => {
        const res = await dosya("rm", "fld_Docs", "ws_t:docs", "--force");
        expect(folder("fld_Docs").state).toBe("trashed");
        expect(file("file_In").state).toBe("trashed");
        expect(deletes()).toEqual(["DELETE /api/folders/fld_Docs"]);
        expect(res.exitCode).toBe(0);
    });

    it("--permanent still erases it, once", async () => {
        const res = await dosya("rm", "file_A", "file_A", "--permanent", "--force");
        expect(file("file_A").state).toBe("purged");
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Permanently deleted 1 item(s)");
    });
});

describe("rm with a folder and something inside it", () => {
    it("deletes a nested folder with the outer one, not on its own", async () => {
        for (const args of [["ws_t:docs", "ws_t:docs/sub"], ["ws_t:docs/sub", "ws_t:docs"], ["fld_Docs", "fld_Sub"]]) {
            requests = [];
            for (const f of [...files, ...folders]) if (f.id !== "file_Old" && f.id !== "fld_Old") f.state = "live";
            const res = await dosya("rm", ...args, "--force");
            expect({ args, code: res.exitCode, deletes: deletes() }).toEqual({ args, code: 0, deletes: ["DELETE /api/folders/fld_Docs"] });
            expect([folder("fld_Docs").state, folder("fld_Sub").state, file("file_Deep").state]).toEqual(["trashed", "trashed", "trashed"]);
        }
    });

    it("trashes a file inside it once, before the folder goes", async () => {
        const res = await dosya("rm", "ws_t:docs", "file_In", "--force");
        expect(deletes()).toEqual(["DELETE /api/files/file_In", "DELETE /api/folders/fld_Docs"]);
        expect(file("file_In").state).toBe("trashed");
        expect(res.exitCode).toBe(0);
    });
});

describe("rm with something that is already in the trash", () => {
    it("refuses instead of erasing it", async () => {
        const res = await dosya("rm", "file_Old");
        expect(file("file_Old").state).toBe("trashed");
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("file_Old: already in the trash, add --permanent to delete it for good");
    });

    it("says so in --json", async () => {
        const res = await dosya("rm", "file_Old", "--json");
        expect(res.exitCode).toBe(1);
        const body = JSON.parse(res.stdout);
        expect(body).toMatchObject({ ok: false, deleted: 0 });
        expect(body.failures).toHaveLength(1);
        expect(body.failures[0].error).toContain("already in the trash");
    });

    it("erases it with --permanent", async () => {
        const res = await dosya("rm", "file_Old", "--permanent", "--force");
        expect(file("file_Old").state).toBe("purged");
        expect(res.exitCode).toBe(0);
    });

    it("still deletes the other targets, with and without a workspace", async () => {
        for (const extra of [[], ["-w", "ws_t"]]) {
            file("file_A").state = "live";
            file("file_B").state = "live";
            const res = await dosya("rm", "file_Old", "file_A", "file_B", ...extra);
            expect([file("file_Old").state, file("file_A").state, file("file_B").state]).toEqual(["trashed", "trashed", "trashed"]);
            expect(res.exitCode).toBe(1);
            expect(res.stdout).toContain("Deleted 2 item(s)");
            expect(res.stderr).toContain("file_Old: already in the trash");
        }
    });

    it("does not erase a folder either", async () => {
        const res = await dosya("rm", "fld_Old", "--force");
        expect(folder("fld_Old").state).toBe("trashed");
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("already in the trash");
    });
});

describe("rm with several targets", () => {
    it("one that cannot be deleted does not stop the others", async () => {
        file("file_A").refuse = { status: 403, error: "This file is locked and cannot be deleted" };
        // With a workspace the files go in one request, without one they do not.
        for (const extra of [[], ["-w", "ws_t"]]) {
            file("file_B").state = "live";
            const res = await dosya("rm", "file_A", "file_Gone", "file_B", ...extra);
            expect([file("file_A").state, file("file_B").state]).toEqual(["live", "trashed"]);
            expect(res.exitCode).toBe(1);
            expect(res.stderr).toContain("file_A: This file is locked");
            expect(res.stderr).toContain("file_Gone: File not found");
            expect(res.stdout).toContain("Deleted 1 item(s)");
        }
    });

    it("a file of another workspace is deleted, not passed over in silence", async () => {
        const res = await dosya("rm", "file_A", "file_Other", "-w", "ws_t");
        expect([file("file_A").state, file("file_Other").state]).toEqual(["trashed", "trashed"]);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Deleted 2 item(s)");
    });

    it("sends no more than 500 ids in one request", async () => {
        files = Array.from({ length: 1201 }, (_, i) => ({ id: `file_${i}`, name: `${i}.log`, parent: null, ws: "ws_t", state: "live" as State }));
        const res = await dosya("rm", "ws_t:*.log");
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Deleted 1201 item(s)");
        expect(files.every(f => f.state === "trashed")).toBe(true);
    });

    it("refuses a whole workspace instead of deleting nothing with exit 0", async () => {
        for (const root of ["ws_t:", "ws_t", "/"]) {
            requests = [];
            const res = await dosya("rm", "file_A", root, "-w", "ws_t", "--force");
            expect({ root, code: res.exitCode, deletes: deletes() }).toEqual({ root, code: 2, deletes: [] });
            expect(res.stderr).toContain("whole workspace");
        }
        expect(file("file_A").state).toBe("live");
    });
});

describe("other commands with the same target more than once", () => {
    it("mv, star, unstar and trash restore act on it once", async () => {
        const moved = await dosya("mv", "file_A", "ws_t:a.txt", "ws_t:docs");
        expect(moved.exitCode).toBe(0);
        expect(moved.stdout).toContain("Moved 1 item(s)");
        for (const command of ["star", "unstar"]) {
            requests = [];
            const res = await dosya(command, "file_A", "ws_t:a.txt", "-w", "ws_t");
            expect({ command, code: res.exitCode }).toEqual({ command, code: 0 });
            expect(res.stdout).toContain("tarred 1 item(s)");
        }
        const restored = await dosya("trash", "restore", "file_Old", "old.txt", "-w", "ws_t");
        expect(restored.exitCode).toBe(0);
        expect(restored.stdout).toContain("Restored 1 item.");
        expect(file("file_Old").state).toBe("live");
    });
});
