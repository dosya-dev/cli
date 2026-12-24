/**
 * Deleting a workspace takes a code from an email and the workspace's name,
 * which only the web app asks for. The command must say so at once: a question
 * and a request first would only end in a refusal.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const PLACE = "https://app.dosya.dev/settings#section-danger";
let requests: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            requests.push(`${req.method} ${new URL(req.url).pathname}`);
            return Response.json({ ok: false, error: "Confirmation is required. Start the deletion from your workspace settings." }, { status: 400 });
        },
    });
});
afterAll(() => server.stop(true));
beforeEach(() => { requests = []; });

const remove = (...args: string[]) => runCli(["workspace", "delete", ...args], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });

describe("workspace delete", () => {
    for (const args of [["ws_a"], ["ws_a", "--force"], ["--id", "ws_a", "-f"], []]) {
        it(`names the place in the web app, without a question or a request: ${["workspace delete", ...args].join(" ")}`, async () => {
            const res = await remove(...args);
            expect(requests).toEqual([]);
            expect(res.stdout).toBe("");
            expect(res.stderr).toBe(`error: A workspace is deleted in the web app, with a code that we send by email. Switch to the workspace there, then open ${PLACE}\n`);
            expect(res.exitCode).toBe(1);
        });
    }

    it("needs no API key to say it", async () => {
        const res = await runCli(["workspace", "delete", "ws_a"], {}, { unsetEnv: ["DOSYA_API_KEY"] });
        expect(res.stderr).toContain(PLACE);
        expect(res.exitCode).toBe(1);
    });

    it("--json prints the failure object", async () => {
        const res = await remove("ws_a", "--force", "--json");
        expect(requests).toEqual([]);
        expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: expect.stringContaining(PLACE), exit_code: 1 });
        expect(res.exitCode).toBe(1);
    });

    it("--help tells it too", async () => {
        const res = await remove("--help");
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("Usage:");
        expect(res.stdout).toContain(PLACE);
        expect(res.stdout).not.toContain("--force");
    });

    it("still refuses a second argument", async () => {
        const res = await remove("ws_a", "ws_b");
        expect(requests).toEqual([]);
        expect(res.exitCode).toBe(2);
    });
});
