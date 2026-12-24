// `member invite --role <name>` when a custom role carries a built-in role's
// name. The custom one used to win, so `--role Viewer` (and even no --role at
// all, with a custom "Member") could hand out any permissions the custom role
// had, while the output printed only the familiar name.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

/** As GET /api/roles returns them: the built-in names are stored in lower case. */
const BUILT_IN = [
    { id: "role_owner", name: "owner", is_builtin: true, is_custom: false, permissions: {} },
    { id: "role_admin", name: "admin", is_builtin: true, is_custom: false, permissions: {} },
    { id: "role_member", name: "member", is_builtin: true, is_custom: false, permissions: {} },
    { id: "role_viewer", name: "viewer", is_builtin: true, is_custom: false, permissions: {} },
];
const custom = (id: string, name: string) => ({ id, name, is_builtin: false, is_custom: true, permissions: { manage_roles: true } });

let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let invites: Record<string, unknown>[] = [];
let roles: unknown[] | null = [];

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            requests.push(`${req.method} ${url.pathname}`);
            if (url.pathname === "/api/roles") {
                return roles === null
                    ? Response.json({ ok: false, error: "You don't have permission to do this" }, { status: 403 })
                    : Response.json({ ok: true, roles, all_permissions: ["manage_roles"] });
            }
            if (url.pathname === "/api/team/invite") {
                const body = await req.json() as Record<string, unknown>;
                // Three names in this spelling, and any id but the owner's.
                const ids = [...BUILT_IN, ...(roles ?? []) as { id: string }[]].map(r => r.id).filter(id => id !== "role_owner");
                if (!["Admin", "Member", "Viewer", ...ids].includes(body.role as string)) {
                    return Response.json({ ok: false, error: "Invalid role" }, { status: 400 });
                }
                invites.push(body);
                return Response.json({ ok: true });
            }
            if (url.pathname === "/api/team") {
                return Response.json({
                    ok: true, invites: [], stats: { members: 2, pending: 0 },
                    members: [
                        { user_id: "u1", name: "Ada", email: "ada@example.com", role_id: "role_viewer", joined_at: 1 },
                        { user_id: "u2", name: "Bob", email: "bob@example.com", role_id: "role_x1", joined_at: 1 },
                        { user_id: "u3", name: "Cat", email: "cat@example.com", role_id: "role_x3", joined_at: 1 },
                    ],
                });
            }
            return Response.json({ ok: false, error: "not found" }, { status: 404 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => {
    requests = [];
    invites = [];
    roles = [...BUILT_IN, custom("role_x1", "Viewer"), custom("role_x2", "Member"), custom("role_x3", "Ops Lead")];
});

const dosya = (...args: string[]) =>
    runCli([...args, "-w", "ws_t"], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
const invite = (...args: string[]) => dosya("member", "invite", "--email", "new@example.com", ...args);

describe("member invite --role", () => {
    it("refuses a name that a built-in and a custom role share, and lists both", async () => {
        const res = await invite("--role", "Viewer");
        expect(invites).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(res.stderr).toContain("role_viewer (built-in)");
        expect(res.stderr).toContain("role_x1 (custom)");
        expect(res.stderr).toContain("--role <id>");
    });

    it("prints the --json failure object for it", async () => {
        const res = await invite("--role", "viewer", "--json");
        expect(invites).toEqual([]);
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, exit_code: 2 });
    });

    it("without --role it is always the built-in Member", async () => {
        const res = await invite();
        expect(res.exitCode).toBe(0);
        expect(invites).toEqual([{ workspace_id: "ws_t", email: "new@example.com", role: "Member" }]);
        expect(res.stdout.trim()).toBe("Invited new@example.com as Member");
    });

    it("refuses an empty --role instead of reading it as Member", async () => {
        for (const value of ["", "  "]) {
            const res = await invite("--role", value);
            expect(res.exitCode).toBe(2);
            expect(res.stderr).toContain("--role is empty");
        }
        expect(requests).toEqual([]);
    });

    it("takes either one by id, and says when the role is a custom one", async () => {
        const mine = await invite("--role", "role_x1");
        expect(mine.exitCode).toBe(0);
        expect(mine.stdout).toContain("Viewer (custom role role_x1)");
        const theirs = await invite("--role", "role_viewer");
        expect(theirs.exitCode).toBe(0);
        expect(theirs.stdout).not.toContain("custom");
        expect(invites.map(i => i.role)).toEqual(["role_x1", "role_viewer"]);
    });

    it("still finds a custom role by a name only it has", async () => {
        const res = await invite("--role", "ops lead");
        expect(res.exitCode).toBe(0);
        expect(invites.map(i => i.role)).toEqual(["role_x3"]);
        expect(res.stdout).toContain("Ops Lead (custom role role_x3)");
    });

    it("passes a built-in name on when the role list cannot be read (the server knows those)", async () => {
        roles = null;
        const res = await invite("--role", "Viewer");
        expect(res.exitCode).toBe(0);
        expect(invites.map(i => i.role)).toEqual(["Viewer"]);
    });

    it("leaves any other spelling to the server then: a custom role may have that name", async () => {
        roles = null;
        const res = await invite("--role", "viewer");
        expect(invites).toEqual([]);
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("Invalid role");
    });

    it("passes a built-in name on when no custom role has it", async () => {
        const res = await invite("--role", "Admin");
        expect(res.exitCode).toBe(0);
        expect(invites.map(i => i.role)).toEqual(["Admin"]);
        expect(res.stdout.trim()).toBe("Invited new@example.com as Admin");
    });

    it("takes a built-in name in any case, when no custom role has it", async () => {
        for (const name of ["admin", "ADMIN", " Admin "]) {
            invites = [];
            const res = await invite("--role", name);
            expect({ name, code: res.exitCode, sent: invites.map(i => i.role) }).toEqual({ name, code: 0, sent: ["Admin"] });
            expect(res.stdout.trim()).toBe("Invited new@example.com as Admin");
        }
        const json = await invite("--role", "admin", "--json");
        expect(JSON.parse(json.stdout)).toEqual({ ok: true, email: "new@example.com", role: "Admin", workspace_id: "ws_t" });
    });

    it("a custom role called Owner can be named: nobody can be invited to be the owner", async () => {
        roles = [...BUILT_IN, custom("role_x9", "Owner")];
        for (const name of ["Owner", "owner"]) {
            invites = [];
            const res = await invite("--role", name);
            expect({ name, code: res.exitCode, sent: invites.map(i => i.role) }).toEqual({ name, code: 0, sent: ["role_x9"] });
            expect(res.stdout).toContain("Owner (custom role role_x9)");
        }
        // Two of them are still two, and the role that is no choice is not listed.
        roles = [...BUILT_IN, custom("role_x9", "Owner"), custom("role_x8", "owner")];
        const two = await invite("--role", "Owner");
        expect(two.exitCode).toBe(2);
        expect(two.stderr).toContain("role_x9 (custom), role_x8 (custom)");
        expect(two.stderr).not.toContain("role_owner");
    });

    it("leaves the owner role itself to the server, which refuses it", async () => {
        for (const name of ["owner", "role_owner"]) {
            const res = await invite("--role", name);
            expect({ name, code: res.exitCode, sent: invites }).toEqual({ name, code: 1, sent: [] });
            expect(res.stderr).toContain("Invalid role");
        }
    });
});

describe("member roles", () => {
    it("prints names and ids that --role takes as they are printed", async () => {
        // Ids and names as long as the API makes them, in the 80 columns of a pipe.
        const long = custom("role_V1StGXR8_Z5jdHi6B-myT", "Regional operations lead, evenings and weekends");
        const wide = custom("role_p0QdL2wK_x7RbNc4T-aZe", "地域オペレーション責任者（夜間・週末担当）");
        roles = [...BUILT_IN, long, wide];
        const table = (await dosya("member", "roles")).stdout.split("\n").slice(2).filter(Boolean);
        const rows = table.map(line => line.split(/ {2,}/));
        expect(rows.map(r => r.slice(0, 2))).toEqual([...BUILT_IN, long, wide].map(r => [r.id, r.name]));
        for (const [id, name] of rows.filter(r => r[0] !== "role_owner")) {
            for (const role of [id, name]) {
                invites = [];
                const res = await invite("--role", role);
                expect({ role, code: res.exitCode, sent: invites.length }).toEqual({ role, code: 0, sent: 1 });
            }
        }
    });
});

describe("member list", () => {
    it("tells a custom role from the built-in one with the same name", async () => {
        const res = await dosya("member", "list");
        const row = (name: string) => res.stdout.split("\n").find(l => l.startsWith(name))!;
        expect(row("Ada")).not.toContain("custom");
        expect(row("Bob")).toContain("Viewer (custom)");
        // Only where the name could be mistaken; every other row is as before.
        expect(row("Cat")).toContain("Ops Lead");
        expect(row("Cat")).not.toContain("custom");
    });
});
