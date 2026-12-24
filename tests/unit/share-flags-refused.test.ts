/**
 * A share flag that would have no effect must stop the command. Dropped in
 * silence, `--password ""` or `share bundle ... --lock view_only` made a link
 * that is open to anyone, with exit 0.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

let requests: { call: string; body: unknown }[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const { pathname } = new URL(req.url);
            const text = await req.text();
            requests.push({ call: `${req.method} ${pathname}`, body: text ? JSON.parse(text) : undefined });
            if (pathname === "/api/folders/tree") return Response.json({ ok: true, folders: [{ id: "fld_docs", name: "docs", parent_id: null }] });
            if (pathname === "/api/files") {
                return Response.json({ ok: true, files: [{ id: "file_A", name: "a.pdf" }, { id: "file_B", name: "b.pdf" }], pagination: { page: 1, per_page: 500, total: 2, total_pages: 1 } });
            }
            if (pathname === "/api/shares") return Response.json({ ok: true, links: [] });
            if (pathname.endsWith("/revoke")) return Response.json({ ok: true });
            if (pathname.endsWith("/share-email")) return Response.json({ ok: true, share_url: "https://dosya.dev/s/e", access_mode: "public" }, { status: 201 });
            if (pathname.endsWith("/share") || pathname.endsWith("/share-bundle")) {
                return Response.json({ ok: true, link: { id: "sl_1", token: "t", url: "https://dosya.dev/s/t", lock_mode: "none", expires_at: null, created_at: 1, file_count: 2 } }, { status: 201 });
            }
            return Response.json({ ok: false, error: "unhandled" }, { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => { requests = []; });

const env = () => ({ DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
const share = (...args: string[]) => runCli(["share", ...args], env());
/** The one request that made a link. */
const created = () => {
    const posts = requests.filter(r => r.call.startsWith("POST "));
    expect(posts.length).toBe(1);
    return posts[0];
};

describe("a share flag without a value", () => {
    const line: [string, string[]][] = [
        ["--password", ["file_A", "--password", ""]],
        ["--password", ["file_A", "--password="]],
        ["--password", ["file_A", "--password"]],
        ["--password", ["file_A", "--password", "--expires", "7d"]],
        // The server trims a password, so blanks protect nothing.
        ["--password", ["file_A", "--password", "   "]],
        ["--expires", ["file_A", "--expires", ""]],
        ["--lock", ["file_A", "--lock", ""]],
        ["--password", ["email", "file_A", "--email", "a@b.com", "--password", ""]],
        ["--email", ["email", "file_A", "--email", ""]],
        ["--password", ["bundle", "file_A", "file_B", "--password", ""]],
        ["--expires", ["bundle", "file_A", "file_B", "--expires", ""]],
        ["--workspace", ["ws_t:a.pdf", "-w", ""]],
        ["--key", ["file_A", "--key", ""]],
    ];
    for (const [flag, args] of line) {
        it(`creates no link: dosya share ${args.map(a => a.trim() === "" ? `"${a}"` : a).join(" ")}`, async () => {
            const res = await share(...args);
            expect(requests).toEqual([]);
            expect(res.exitCode).toBe(2);
            expect(res.stderr).toContain(`${flag} is empty`);
            expect(res.stdout).toBe("");
        });
    }

    it("prints the --json failure object", async () => {
        const res = await share("file_A", "--lock", "", "--json");
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 2 });
        expect(res.exitCode).toBe(2);
    });
});

describe("a flag the share command does not use", () => {
    const line: [string, string, string[]][] = [
        ["--restrict", "dosya share", ["file_A", "--restrict"]],
        ["--email", "dosya share", ["file_A", "--email", "a@b.com"]],
        ["--force", "dosya share", ["file_A", "--force"]],
        ["--dry-run", "dosya share", ["file_A", "--dry-run"]],
        ["--restrict", "dosya share bundle", ["bundle", "file_A", "file_B", "--email", "a@b.com", "--restrict"]],
        ["--expires", "dosya share list", ["list", "-w", "ws_t", "--expires", "7d"]],
        ["--password", "dosya share revoke", ["revoke", "sl_1", "--password", "secret-word"]],
        ["--recursive", "dosya share email", ["email", "file_A", "--email", "a@b.com", "-r"]],
    ];
    for (const [flag, command, args] of line) {
        it(`is refused before any request: dosya share ${args.join(" ")}`, async () => {
            const res = await share(...args);
            expect(requests).toEqual([]);
            expect(res.exitCode).toBe(2);
            expect(res.stderr).toContain(flag);
            expect(res.stderr).toContain(`${command} `);
        });
    }

    it("the refusal says how to email a link", async () => {
        expect((await share("file_A", "--email", "a@b.com", "--restrict")).stderr).toContain("dosya share email <file|folder> --email <address>");
    });

    it("--help still explains the command", async () => {
        const res = await share("bundle", "--help", "--restrict", "--password", "");
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("dosya share bundle <file...>");
    });
});

describe("a flag the server can honour is passed on", () => {
    it("share email: --expires and --lock", async () => {
        const res = await share("email", "file_A", "--email", "a@b.com", "--expires", "7d", "--lock", "view_only");
        expect(res.exitCode).toBe(0);
        expect(created()).toMatchObject({ call: "POST /api/files/file_A/share-email", body: { emails: ["a@b.com"], expires_in_days: 7, lock_mode: "view_only" } });
    });

    it("share email of a folder: --lock full_lock with a password", async () => {
        const res = await share("email", "fld_docs", "--email", "a@b.com", "--restrict", "--lock", "full_lock", "--password", "secret-word");
        expect(res.exitCode).toBe(0);
        expect(created()).toEqual({
            call: "POST /api/folders/fld_docs/share-email",
            body: { emails: ["a@b.com"], message: "", restrict_to_recipients: true, password: "secret-word", lock_mode: "full_lock" },
        });
    });

    it("share bundle: --lock", async () => {
        const res = await share("bundle", "file_A", "file_B", "--lock", "view_only", "--expires", "3");
        expect(res.exitCode).toBe(0);
        expect(created()).toEqual({ call: "POST /api/files/share-bundle", body: { file_ids: ["file_A", "file_B"], lock_mode: "view_only", expires_in_days: 3 } });
    });

    it("--message is shown to the people who open the link", async () => {
        expect((await share("file_A", "--message", "The final numbers")).exitCode).toBe(0);
        expect(created().body).toEqual({ message: "The final numbers" });
        requests = [];
        expect((await share("bundle", "file_A", "file_B", "--message", "Both parts")).exitCode).toBe(0);
        expect(created().body).toEqual({ file_ids: ["file_A", "file_B"], message: "Both parts" });
    });
});

describe("a flag that makes no difference to who can open the link", () => {
    it("an email with an empty note is sent without one", async () => {
        for (const note of [["--message", ""], ["--message", "  "], ["--message="], ["--message"]]) {
            requests = [];
            const res = await share("email", "file_A", "--email", "a@b.com", "--expires", "7d", ...note);
            expect({ note, code: res.exitCode, said: res.stderr }).toEqual({ note, code: 0, said: "" });
            expect(created()).toEqual({
                call: "POST /api/files/file_A/share-email",
                body: { emails: ["a@b.com"], message: "", restrict_to_recipients: false, expires_in_days: 7 },
            });
        }
    });

    it("a link with an empty note is a link without one", async () => {
        expect((await share("file_A", "--message", "")).exitCode).toBe(0);
        expect(created()).toEqual({ call: "POST /api/files/file_A/share", body: {} });
        requests = [];
        expect((await share("bundle", "file_A", "file_B", "--message", " ")).exitCode).toBe(0);
        expect(created()).toEqual({ call: "POST /api/files/share-bundle", body: { file_ids: ["file_A", "file_B"] } });
    });

    it("--force revokes, as it always did", async () => {
        for (const force of ["--force", "-f"]) {
            requests = [];
            const res = await share("revoke", "sl_1", force);
            expect([res.exitCode, res.stdout, res.stderr]).toEqual([0, "Revoked sl_1\n", ""]);
            expect(requests.map(r => r.call)).toEqual(["POST /api/shares/sl_1/revoke"]);
        }
    });
});

describe("a value that is wrong", () => {
    const line: string[][] = [
        ["file_A", "--lock", "view"],
        ["email", "file_A", "--email", "a@b.com", "--lock", "view"],
        ["bundle", "file_A", "--lock", "locked"],
        ["file_A", "--lock", "full_lock"],
        ["email", "file_A", "--email", "a@b.com", "--lock", "full_lock"],
        ["bundle", "file_A", "--lock", "full_lock"],
        ["email", "file_A", "--email", "a@b.com", "--expires", "soon"],
        ["email", "file_A", "--email", "a@b.com", "--expires", "0"],
        ["email", "file_A", "--email", "a@b.com", "--expires", "4000"],
        ["bundle", "file_A", "--password", "short"],
    ];
    for (const args of line) {
        it(`is refused by every share command: dosya share ${args.join(" ")}`, async () => {
            // Also without a key: the command line is wrong whoever runs it.
            const res = await runCli(["share", ...args], { DOSYA_API_BASE: `http://localhost:${server.port}` }, { unsetEnv: ["DOSYA_API_KEY"] });
            expect(requests).toEqual([]);
            expect(res.exitCode).toBe(2);
        });
    }
});

describe("ordinary share commands", () => {
    it("send what they always sent", async () => {
        const plain = await share("file_A");
        expect([plain.exitCode, plain.stdout]).toEqual([0, "https://dosya.dev/s/t\n"]);
        expect(created()).toEqual({ call: "POST /api/files/file_A/share", body: {} });

        requests = [];
        expect((await share("ws_t:docs", "--expires", "7d", "--password", "secret-word", "--lock", "none", "--strip-metadata")).exitCode).toBe(0);
        expect(created()).toEqual({ call: "POST /api/folders/fld_docs/share", body: { expires_in_days: 7, password: "secret-word", lock_mode: "none", strip_metadata: true } });

        requests = [];
        expect((await share("email", "a.pdf", "-w", "ws_t", "--email", "a@b.com, C@d.com", "--message", " hi ")).exitCode).toBe(0);
        expect(created()).toEqual({ call: "POST /api/files/file_A/share-email", body: { emails: ["a@b.com", "c@d.com"], message: "hi", restrict_to_recipients: false } });
    });

    it("take the global flags", async () => {
        const global = ["-w", "ws_t", "--timeout", "20", "--no-color", "--debug", "-q", "-j", "-k", "dos_other"];
        expect((await share("file_A", ...global)).exitCode).toBe(0);
        expect((await share("list", ...global)).exitCode).toBe(0);
        expect((await share("revoke", "sl_1", ...global)).exitCode).toBe(0);
        expect(requests.map(r => r.call)).toEqual(["POST /api/files/file_A/share", "GET /api/shares", "POST /api/shares/sl_1/revoke"]);
    });
});
