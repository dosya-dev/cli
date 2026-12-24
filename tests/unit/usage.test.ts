/**
 * `dosya usage` says how much still fits, not only how full the workspace is.
 * All workspaces of an account share one storage, so a workspace at 29 percent
 * can be close to the point where an upload is refused.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

const GB = 1024 ** 3;
/** 300 GB of 1 TB, the only workspace of the account. */
const ALONE = {
    total_files: 1200, files_this_week: 3, shared_externally: 2, plan: "pro",
    total_bytes: 300 * GB, storage_cap_bytes: 1024 * GB, storage_free_bytes: 724 * GB,
    account_limit_bytes: 1024 * GB, account_used_bytes: 300 * GB,
};
let stats: Record<string, unknown> = {};
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true, stats, storage_breakdown: [], region_breakdown: [] }) });
});
afterAll(() => server.stop(true));
beforeEach(() => { stats = ALONE; });

const usage = (...flags: string[]) => runCli(["usage", "-w", "ws_t", "--no-color", ...flags], { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" });
/** The "Free:" line, or null when there is none. */
const freeLine = async () => {
    const res = await usage();
    expect([res.exitCode, res.stderr]).toEqual([0, ""]);
    return res.stdout.split("\n").find(l => l.startsWith("Free:")) ?? null;
};

describe("what still fits", () => {
    it("is one line below the storage", async () => {
        expect((await usage()).stdout).toBe([
            "Plan:    pro",
            "Storage: 300.0 GB / 1.00 TB  (29%)",
            "         #######-----------------",
            "Free:    724.0 GB",
            "Files:   1200  (+3 this week)",
            "Shared:  2",
            "",
        ].join("\n"));
    });

    it("names the reason when other workspaces have taken most of the storage", async () => {
        stats = { ...ALONE, storage_free_bytes: 24 * GB, account_used_bytes: 1000 * GB };
        expect(await freeLine()).toBe("Free:    24.0 GB  (other workspaces use the same storage)");
    });

    it("says 0 B when the others have taken all of it", async () => {
        stats = { ...ALONE, storage_free_bytes: 0, account_used_bytes: 1024 * GB };
        expect(await freeLine()).toBe("Free:    0 B  (other workspaces use the same storage)");
    });

    it("has no note when others use the storage but this workspace's own limit comes first", async () => {
        stats = { ...ALONE, storage_cap_bytes: 310 * GB, storage_free_bytes: 10 * GB, account_used_bytes: 500 * GB };
        expect(await freeLine()).toBe("Free:    10.0 GB");
    });

    it("has no note when there is no other workspace", async () => {
        // The account got smaller than the limit that was set for this workspace.
        stats = { ...ALONE, account_limit_bytes: 305 * GB, storage_free_bytes: 5 * GB };
        expect(await freeLine()).toBe("Free:    5.0 GB");
    });

    it("is 0 B without a note in a workspace that is over its limit", async () => {
        stats = { ...ALONE, total_bytes: 1100 * GB, account_used_bytes: 1100 * GB, storage_free_bytes: 0 };
        expect(await freeLine()).toBe("Free:    0 B");
    });

    it("is left out with a server that does not send it", async () => {
        const { storage_free_bytes: _free, account_limit_bytes: _limit, account_used_bytes: _used, ...older } = ALONE;
        stats = older;
        expect(await freeLine()).toBeNull();
    });
});

it("--json passes the server's numbers on", async () => {
    stats = { ...ALONE, storage_free_bytes: 24 * GB, account_used_bytes: 1000 * GB };
    const res = await usage("--json");
    expect(JSON.parse(res.stdout)).toEqual({ stats, storage_breakdown: [], region_breakdown: [] });
    expect([res.exitCode, res.stderr]).toEqual([0, ""]);
});
