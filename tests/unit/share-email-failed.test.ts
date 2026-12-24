/**
 * `dosya share email` when the mail to one of the addresses could not be sent.
 * The link is made and the others have it, so the server answers without an
 * error and lists the addresses that failed, in lower case. When no mail could
 * be sent it answers with an error and takes the link back; only where that
 * failed as well does it name the link that is left.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const LINK = "https://dosya.dev/s/e";
/** What to do about an address that got no mail. */
const byHand = `Send the link yourself: ${LINK}\nDo not run the command again: that makes a second link and emails everybody once more.\n`;
let server: ReturnType<typeof Bun.serve>;
/** What the server says about the mails; the rest of the answer is always the same. */
let mails: Record<string, unknown> = {};
/** Takes the place of that answer. */
let refusal: Response | null = null;
/** How long the server takes to answer, in milliseconds. */
let slow = 0;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const { pathname } = new URL(req.url);
            if (pathname === "/api/folders/tree") return Response.json({ ok: true, folders: [{ id: "fld_docs", name: "docs", parent_id: null }] });
            if (pathname === "/api/files") return Response.json({ ok: true, files: [], pagination: { page: 1, per_page: 500, total: 0, total_pages: 1 } });
            if (req.method !== "POST" || !pathname.endsWith("/share-email")) return Response.json({ ok: false, error: "unhandled" }, { status: 404 });
            const { restrict_to_recipients: restricted } = await req.json() as { restrict_to_recipients: boolean };
            await Bun.sleep(slow);
            return refusal ?? Response.json({ ok: true, share_url: LINK, access_mode: restricted ? "restricted" : "public", ...mails }, { status: 201 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => { mails = {}; refusal = null; slow = 0; });

const email = (to: string, ...flags: string[]) => runCli(["share", "email", "file_a", "--email", to, ...flags], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("share email when one address could not be mailed", () => {
    beforeEach(() => { mails = { sent: 1, failed: ["b@example.test"] }; });

    it("names only who got it, says who did not, and exits 1", async () => {
        const res = await email("a@example.test, B@Example.test");
        expect(res.stdout).toBe(`Emailed a@example.test (anyone with the link can open it): ${LINK}\n`);
        expect(res.stderr).toBe(`Not sent to B@Example.test. ${byHand}`);
        expect(res.exitCode).toBe(1);
    });

    it("--json has the server's answer and the standard failure fields", async () => {
        const res = await email("a@example.test,b@example.test", "--restrict", "--json");
        expect(JSON.parse(res.stdout)).toEqual({
            ok: false, error: "b@example.test: the email could not be sent", exit_code: 1,
            share_url: LINK, access_mode: "restricted", sent: 1, failed: ["b@example.test"],
            failures: [{ target: "b@example.test", error: "the email could not be sent" }],
        });
        expect([res.exitCode, res.stderr]).toEqual([1, ""]);
    });

    it("--quiet still says who did not get it, with the link", async () => {
        const res = await email("a@example.test,b@example.test", "-q");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "", `Not sent to b@example.test. ${byHand}`]);
    });

    it("a folder too, and an address that was typed twice is named once", async () => {
        const res = await runCli(
            ["share", "email", "ws_t:docs", "--restrict", "--email", "a@example.test,b@example.test,B@example.test"],
            { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
        );
        expect(res.stdout).toBe(`Emailed a@example.test (only the recipients can open it): ${LINK}\n`);
        expect(res.stderr).toBe(`Not sent to b@example.test. ${byHand}`);
        expect(res.exitCode).toBe(1);
    });

    it("several", async () => {
        mails = { sent: 1, failed: ["b@example.test", "c@example.test"] };
        const res = await email("b@example.test,a@example.test,c@example.test");
        expect(res.stdout).toBe(`Emailed a@example.test (anyone with the link can open it): ${LINK}\n`);
        expect(res.stderr).toBe(`Not sent to b@example.test, c@example.test. ${byHand}`);
        expect(res.exitCode).toBe(1);
    });
});

describe("share email when nobody could be mailed", () => {
    it("fails with the server's sentence", async () => {
        refusal = Response.json({ ok: false, error: "Could not send email" }, { status: 500 });
        const res = await email("a@example.test,b@example.test");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "", "error: Could not send email\n"]);
    });

    it("names no link in --json either, because it was taken back", async () => {
        refusal = Response.json({ ok: false, error: "Could not send email" }, { status: 500 });
        const res = await email("a@example.test", "--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: "Could not send email", exit_code: 1 });
        expect([res.exitCode, res.stderr]).toEqual([1, "error: Could not send email\n"]);
    });

    it("hands on the link that is left when it could not be taken back", async () => {
        const left = "We could not send the email, but the link was created and works. You can copy or revoke it in your shared links.";
        const answer = () => Response.json({ ok: false, error: left, link_id: "lnk_e", share_url: LINK }, { status: 500 });
        refusal = answer();
        const text = await email("a@example.test");
        expect([text.exitCode, text.stdout, text.stderr]).toEqual([1, "", `error: ${left}\n`]);
        refusal = answer();
        const json = await email("a@example.test", "--json");
        expect(JSON.parse(json.stdout)).toEqual({ ok: false, error: left, exit_code: 1, link_id: "lnk_e", share_url: LINK });
        expect([json.exitCode, json.stderr]).toEqual([1, `error: ${left}\n`]);
    });

    it("any other refusal is told as it always was", async () => {
        refusal = Response.json({ ok: false, error: "You have reached the limit of 5 active links", error_code: "active_links_limit" }, { status: 402 });
        const res = await email("a@example.test", "--json");
        expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: "You have reached the limit of 5 active links", exit_code: 1, code: "active_links_limit" });
        expect([res.exitCode, res.stderr]).toEqual([1, "error: You have reached the limit of 5 active links\n"]);
    });

    it("does not say that somebody got it when the answer is not an error", async () => {
        mails = { sent: 0, failed: ["a@example.test"] };
        const res = await email("a@example.test");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([1, "", `Not sent to a@example.test. ${byHand}`]);
    });
});

describe("share email when everybody was mailed", () => {
    for (const [name, answer] of [["none failed", { sent: 2, failed: [] }], ["a server that does not say", {}]] as const) {
        it(`answers as it always did (${name})`, async () => {
            mails = answer;
            const text = await email("a@example.test,B@example.test");
            expect([text.exitCode, text.stdout, text.stderr]).toEqual([0, `Emailed a@example.test, B@example.test (anyone with the link can open it): ${LINK}\n`, ""]);
            const json = await email("a@example.test,B@example.test", "--json");
            expect(JSON.parse(json.stdout)).toEqual({ ok: true, share_url: LINK, access_mode: "public", ...answer });
            expect([json.exitCode, json.stderr]).toEqual([0, ""]);
        });
    }
});

describe("share email when the answer does not come in time", () => {
    it("does not advise to try again, because the link and the mails may be out", async () => {
        slow = 2_000;
        const res = await email("a@example.test", "--timeout", "1");
        expect([res.exitCode, res.stdout, res.stderr]).toEqual([4, "", "error: We got no answer, so the link may exist and the emails may be sent. Check 'dosya share list' before you run this again.\n"]);
    });
});
