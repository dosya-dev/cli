/**
 * `dosya rm` when some of the targets cannot be deleted. The server refuses a
 * whole batch for one locked file in it, and a folder for one locked file below
 * it. What can go has to go, what stays has to be named, and the numbers have
 * to add up. The local API here refuses like the real one does.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

interface Refusal { status: number; error: string; code?: string }
/** `foreign`: somebody else's, for a member who may delete their own files only. */
interface Item { id: string; name: string; parent: string | null; state: "live" | "trashed" | "purged"; refuse?: Refusal; foreign?: true }

const LOCKED: Refusal = { status: 403, error: "This file is locked and cannot be deleted" };
const IN_LOCKED_FOLDER: Refusal = { status: 403, error: "This file is inside a locked folder. Unlock the folder to delete it." };
const IN_LOCKED_BACKUP: Refusal = { status: 423, error: "backup_locked" };
const NOT_YOURS: Refusal = { status: 403, error: "You don't have permission to delete this file" };

let server: ReturnType<typeof Bun.serve>;
let files: Item[] = [];
let folders: Item[] = [];
/** Every request that asks for a delete, as "METHOD path". */
let deletes: string[] = [];
/** Answers a delete instead of the API, by how many there were before it. */
let instead: (call: string, before: number) => Refusal | null = () => null;

const file = (id: string) => files.find(f => f.id === id)!;
const under = (id: string, list: Item[]): Item[] => [
    ...list.filter(x => x.parent === id && x.state === "live"),
    ...folders.filter(f => f.parent === id && f.state === "live").flatMap(f => under(f.id, list)),
];

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const say = (r: Refusal) => Response.json({ ok: false, error: r.error, ...(r.code ? { code: r.code } : {}) }, { status: r.status });
            if (url.pathname === "/api/folders/tree") {
                return Response.json({ ok: true, folders: folders.filter(f => f.state === "live").map(f => ({ id: f.id, name: f.name, parent_id: f.parent })) });
            }
            if (req.method === "GET") {
                const rows = files.filter(f => f.state === "live" && f.parent === url.searchParams.get("folder_id"));
                return Response.json({ ok: true, files: rows.map(f => ({ id: f.id, name: f.name })), pagination: { page: 1, total_pages: 1, next_cursor: null } });
            }
            const call = `${req.method} ${url.pathname}`;
            deletes.push(call);
            const other = instead(call, deletes.length - 1);
            if (other) return say(other);
            if (url.pathname === "/api/files/batch-delete") {
                const { file_ids } = await req.json() as { file_ids: string[] };
                const ids = new Set(file_ids);
                const asked = files.filter(f => ids.has(f.id) && f.state === "live");
                // One of them is enough, and nothing is written.
                const refused = asked.find(f => f.refuse);
                if (refused) return say(refused.refuse!);
                const moved = asked.filter(f => !f.foreign);
                for (const f of moved) f.state = "trashed";
                return Response.json({ ok: true, deleted: moved.length, deleted_ids: moved.map(f => f.id) });
            }
            const [, , kind, id] = url.pathname.split("/");
            const item = (kind === "files" ? files : folders).find(x => x.id === id && x.state !== "purged");
            if (!item) return say({ status: 404, error: "Not found" });
            if (item.refuse) return say(item.refuse);
            if (item.foreign) return say(NOT_YOURS);
            if (item.state === "trashed") {
                if (url.searchParams.get("trash_only") === "1") return Response.json({ ok: true, already_trashed: true });
                item.state = "purged";
                return Response.json({ ok: true, permanent: true });
            }
            if (kind === "folders") {
                const inside = [...under(id, files), ...under(id, folders)];
                if (inside.some(x => x.refuse)) return say({ status: 403, error: "This folder contains a locked file and cannot be deleted" });
                for (const x of inside) x.state = "trashed";
            }
            item.state = "trashed";
            return Response.json({ ok: true, permanent: false });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    deletes = [];
    instead = () => null;
    files = Array.from({ length: 10 }, (_, i) => ({ id: `file_${i}`, name: `a${i}.txt`, parent: null, state: "live" }));
    folders = [];
});

const rm = (...args: string[]) => runCli(["rm", ...args], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
const TEN = ["-w", "ws_t", ...Array.from({ length: 10 }, (_, i) => `a${i}.txt`)];
const live = (list: Item[]) => list.filter(x => x.state === "live").map(x => x.id);
const logs = (count: number): Item[] => Array.from({ length: count }, (_, i) => ({ id: `file_${i}`, name: `${String(i).padStart(4, "0")}.log`, parent: null, state: "live" }));

describe("rm with files that cannot be deleted among others", () => {
    it("deletes the others, and says for each one that stays why", async () => {
        file("file_2").refuse = LOCKED;
        file("file_5").refuse = IN_LOCKED_FOLDER;
        file("file_7").refuse = IN_LOCKED_BACKUP;
        const res = await rm(...TEN);
        expect(live(files)).toEqual(["file_2", "file_5", "file_7"]);
        expect(files.filter(f => f.state === "purged")).toEqual([]);
        expect(res.stderr).toBe([
            "Failed: a2.txt: This file is locked and cannot be deleted",
            "Failed: a5.txt: This file is inside a locked folder. Unlock the folder to delete it.",
            "Failed: a7.txt: backup_locked\n",
        ].join("\n"));
        expect(res.stdout).toBe("Deleted 7 item(s) (recoverable).\n");
        expect(res.exitCode).toBe(1);
    });

    it("says so in --json", async () => {
        file("file_2").refuse = LOCKED;
        const res = await rm(...TEN, "--json");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 1, deleted: 9, failures: [{ target: "a2.txt", error: LOCKED.error }] });
        expect(res.exitCode).toBe(1);
    });

    it("finds one among 1,200 with a few more requests", async () => {
        files = logs(1_200);
        file("file_623").refuse = LOCKED;
        const res = await rm("ws_t:*.log");
        expect(live(files)).toEqual(["file_623"]);
        expect(res.stderr).toBe("Failed: 0623.log: This file is locked and cannot be deleted\n");
        expect(res.stdout).toBe("Deleted 1199 item(s) (recoverable).\n");
        // Three batches without it, and these to find it.
        expect(deletes.length - 3).toBeLessThanOrEqual(25);
    });

    it("finds many of them, wherever they are among the others", async () => {
        files = logs(500);
        const locked = files.filter((_, i) => i % 5 === 3);
        for (const f of locked) f.refuse = LOCKED;
        const res = await rm("ws_t:*.log", "--json");
        expect(live(files)).toEqual(locked.map(f => f.id));
        const body = JSON.parse(res.stdout) as { deleted: number; failures: { target: string }[] };
        expect(body.deleted).toBe(500 - locked.length);
        expect(body.failures.map(f => f.target).sort()).toEqual(locked.map(f => f.name));
        // One request for each file, and a few that found out that it takes that.
        expect(deletes.length).toBeLessThanOrEqual(600);
    });

    it("asks no more than 100 times for a member who may not delete anything", async () => {
        files = logs(1_200);
        for (const f of files) f.refuse = NOT_YOURS;
        const res = await rm("ws_t:*.log", "--json");
        expect(live(files).length).toBe(1_200);
        expect(deletes.length).toBeLessThanOrEqual(3 + 100);
        // Nothing went and everything was forbidden.
        expect(res.exitCode).toBe(5);
        const body = JSON.parse(res.stdout) as { error: string; deleted: number; failures: { target: string; error: string }[]; not_tried: number };
        expect(body.deleted).toBe(0);
        // Each one that was asked for has its name and its reason, the rest is counted.
        const names = new Set(files.map(f => f.name));
        expect(body.failures.filter(f => !names.has(f.target) || f.error !== NOT_YOURS.error)).toEqual([]);
        expect(body.failures.length).toBeGreaterThan(20);
        expect(body.failures.length + body.not_tried).toBe(1_200);
        expect(body.error).toStartWith(`${body.failures.length} target(s) failed; first: `);
    });

    it("stops asking for a locked backup folder too, and does not call that a missing permission", async () => {
        files = logs(600);
        for (const f of files) f.refuse = IN_LOCKED_BACKUP;
        const res = await rm("ws_t:*.log");
        expect(live(files).length).toBe(600);
        expect(deletes.length).toBeLessThanOrEqual(2 + 100);
        expect(res.stderr).toMatch(/^(Failed: \d{4}\.log: backup_locked\n)+\d+ more target\(s\) were not tried\. We stop after 100 refusals in a row\.\n$/);
        // 5 is for a missing permission; a lock on one file exits 1 too.
        expect(res.exitCode).toBe(1);
    });

    it("names every file of somebody else, for a member who may delete their own only", async () => {
        files = logs(300);
        for (const f of files.slice(0, 250)) f.foreign = true;
        file("file_280").refuse = LOCKED;
        const res = await rm("ws_t:*.log", "--json");
        const stay = [...files.slice(0, 250), file("file_280")];
        expect(live(files)).toEqual(stay.map(f => f.id));
        const body = JSON.parse(res.stdout) as { deleted: number; failures: { target: string }[] };
        expect(body.deleted).toBe(49);
        expect(body.failures.map(f => f.target).sort()).toEqual(stay.map(f => f.name));
    });

    it("--permanent erases the others and leaves that one where it is", async () => {
        file("file_2").refuse = LOCKED;
        const res = await rm(...TEN, "--permanent", "--force");
        expect(live(files)).toEqual(["file_2"]);
        expect(files.filter(f => f.state === "purged").length).toBe(9);
        expect(res.stderr).toBe("Failed: a2.txt: This file is locked and cannot be deleted\n");
        expect(res.stdout).toBe("Permanently deleted 9 item(s).\n");
        expect(res.exitCode).toBe(1);
    });

    it("does not ask again after an answer that leaves open what was deleted", async () => {
        instead = () => ({ status: 500, error: "Something went wrong" });
        const res = await rm(...TEN);
        expect(deletes).toEqual(["POST /api/files/batch-delete"]);
        expect(res.stderr).toBe("Failed: 10 files: Something went wrong\n");
        expect(res.exitCode).toBe(1);
    });

    it("stops when the service is paused on the way, and the numbers still add up", async () => {
        file("file_2").refuse = LOCKED;
        instead = (_, before) => (before === 4 ? { status: 503, error: "Paused", code: "surface_disabled" } : null);
        const res = await rm(...TEN, "--json");
        const body = JSON.parse(res.stdout) as { deleted: number; failures: { target: string }[]; not_tried: number };
        expect(res.exitCode).toBe(75);
        expect(body.deleted).toBe(files.filter(f => f.state === "trashed").length);
        const failed = body.failures.reduce((n, f) => n + Number(/^(\d+) files$/.exec(f.target)?.[1] ?? 1), 0);
        expect(body.deleted + failed + body.not_tried).toBe(10);
        expect(deletes.length).toBe(5);
    });

    it("costs nothing extra when all of them can go", async () => {
        const res = await rm(...TEN);
        expect(res.exitCode).toBe(0);
        expect(deletes).toEqual(["POST /api/files/batch-delete"]);
    });
});

describe("rm with a folder inside another one on the list", () => {
    beforeEach(() => {
        const at = (id: string, name: string, parent: string | null): Item => ({ id, name, parent, state: "live" });
        folders = [at("fld_docs", "docs", null), at("fld_in", "inner", "fld_docs"), at("fld_deep", "deep", "fld_in")];
        files = [at("file_contract", "contract.pdf", "fld_docs"), at("file_note", "note.txt", "fld_in"), at("file_old", "old.txt", "fld_deep")];
    });
    const DOCS = ["ws_t:docs", "ws_t:docs/inner", "--force"];

    it("the inner one goes with the outer one, and is counted as that", async () => {
        const res = await rm(...DOCS);
        expect(deletes).toEqual(["DELETE /api/folders/fld_docs"]);
        expect(live([...files, ...folders])).toEqual([]);
        expect(res.stdout).toBe("1 folder(s) inside another folder on the list went with it.\nDeleted 1 item(s) (recoverable).\n");
        folders.forEach(f => { f.state = "live"; });
        const json = await rm(...DOCS, "--json");
        expect(JSON.parse(json.stdout)).toEqual({ ok: true, deleted: 1, permanent: false, failures: [], deleted_with_parent: 1 });
    });

    it("the inner one is deleted on its own when the outer one is refused", async () => {
        file("file_contract").refuse = LOCKED;
        for (const args of [DOCS, ["ws_t:docs/inner", "ws_t:docs", "--force"], ["fld_docs", "fld_in", "-w", "ws_t", "--force"]]) {
            for (const x of [...files, ...folders]) x.state = "live";
            const res = await rm(...args);
            expect({ args, live: live([...files, ...folders]) }).toEqual({ args, live: ["file_contract", "fld_docs"] });
            expect(res.stderr).toMatch(/^Failed: (docs|fld_docs): This folder contains a locked file and cannot be deleted\n$/);
            expect(res.stdout).toBe("Deleted 1 item(s) (recoverable).\n");
            expect(res.exitCode).toBe(1);
        }
    });

    it("the numbers in --json are what happened", async () => {
        file("file_contract").refuse = LOCKED;
        const body = JSON.parse((await rm(...DOCS, "--json")).stdout);
        expect(body).toMatchObject({ ok: false, deleted: 1, failures: [{ target: "docs" }] });
        expect(body).not.toHaveProperty("deleted_with_parent");
    });

    it("both are named when both are refused", async () => {
        file("file_note").refuse = LOCKED;
        const res = await rm(...DOCS);
        expect(res.stderr).toBe([
            "Failed: docs: This folder contains a locked file and cannot be deleted",
            "Failed: inner: This folder contains a locked file and cannot be deleted\n",
        ].join("\n"));
        expect(res.stdout).toBe("Deleted 0 item(s) (recoverable).\n");
        expect(res.exitCode).toBe(5);
    });

    it("of three, the innermost goes with the one that can go", async () => {
        file("file_contract").refuse = LOCKED;
        const res = await rm("ws_t:docs/inner/deep", "ws_t:docs", "ws_t:docs/inner", "--force", "--json");
        expect(deletes).toEqual(["DELETE /api/folders/fld_docs", "DELETE /api/folders/fld_in"]);
        expect(JSON.parse(res.stdout)).toMatchObject({ deleted: 1, deleted_with_parent: 1, failures: [{ target: "docs" }] });
        expect(live(folders)).toEqual(["fld_docs"]);
    });

    it("is not tried any more when the service is paused", async () => {
        instead = () => ({ status: 503, error: "Paused", code: "surface_disabled" });
        const res = await rm(...DOCS, "--json");
        expect(res.exitCode).toBe(75);
        expect(deletes.length).toBe(1);
        expect(JSON.parse(res.stdout)).toMatchObject({ deleted: 0, failures: [{ target: "docs" }], not_tried: 1 });
    });
});
