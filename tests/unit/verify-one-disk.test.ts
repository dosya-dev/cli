import { describe, it, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";

setDefaultTimeout(60_000);

let server: ReturnType<typeof Bun.serve>;
let home: string;

beforeAll(() => {
    // dosya holds a.txt and nothing else.
    const file = {
        id: "f1", name: "a.txt", folder_id: null, size_bytes: 1, mime_type: null, updated_at: 1,
        current_version: 1, content_hash: createHash("sha256").update("A").digest("hex"), hash_status: "ok",
    };
    server = Bun.serve({
        port: 0,
        fetch: (req) => new URL(req.url).pathname === "/api/sync/snapshot"
            ? Response.json({ ok: true, folders: [], files: [file], nextCursor: null, hasMore: false })
            : Response.json({ ok: false, error: "unhandled" }, { status: 404 }),
    });
    home = mkdtempSync(join(tmpdir(), "dosya-one-disk-"));
    // A test cannot mount a disk, so a folder named "disk" claims to be one.
    writeFileSync(join(home, "other-disk.js"), `
        const p = require("fs/promises");
        const real = p.stat;
        p.stat = async (path, ...rest) => {
            const st = await real(path, ...rest);
            if (/[\\\\/]disk$/.test(String(path))) st.dev = Number(st.dev) + 1;
            return st;
        };`);
});
afterAll(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
});

async function verifyPair(oneFileSystem?: boolean) {
    const local = mkdtempSync(join(home, "tree-"));
    writeFileSync(join(local, "a.txt"), "A");
    mkdirSync(join(local, "disk"));
    writeFileSync(join(local, "disk", "big.iso"), "not on dosya");

    const xdg = mkdtempSync(join(home, "xdg-"));
    mkdirSync(join(xdg, "dosya/sync"), { recursive: true });
    writeFileSync(join(xdg, "dosya/sync/config.json"), JSON.stringify({
        pairs: [{
            id: "a1b2c3d4e5f6", local, remoteWorkspaceId: "ws_t", remoteFolderId: null,
            syncMode: "push-safe", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 1000,
            ...(oneFileSystem ? { oneFileSystem } : {}),
        }],
    }));
    const run = await runCli(["verify", "--pair", "a1b2c3d4e5f6", "--json"], {
        DOSYA_API_BASE: `http://localhost:${server.port}`,
        DOSYA_API_KEY: "dos_test",
        XDG_CONFIG_HOME: xdg,
        BUN_OPTIONS: `--preload=${join(home, "other-disk.js")}`,
    });
    return { code: run.exitCode, report: JSON.parse(run.stdout) };
}

describe("verify of a pair with another disk inside its folder", () => {
    it("does not fail a pair that stays on one disk for the files on the other", async () => {
        const { code, report } = await verifyPair(true);
        expect(report).toMatchObject({
            ok: true, checked: 1, missing: [], skipped: [{ path: "disk", reason: "other-filesystem" }],
        });
        expect(code).toBe(0);
    });

    it("counts them for every other pair", async () => {
        const { code, report } = await verifyPair();
        expect(report.ok).toBe(false);
        expect(JSON.stringify(report.missing)).toContain("disk/big.iso");
        expect(code).toBe(6);
    });
});
