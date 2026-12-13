/**
 * Bug report 2026-12-05 (CLI 1.1.8), the smaller fixes:
 *
 * M5:       `trash empty` read only the first 500 trash entries.
 * Issue 10: `upload -r` uploaded the CLI's own `.dosya-upload` resume files.
 * Issue 9:  the session cap used by sync (clampToSessionCap).
 * Issues 1/2 (client half): the D1 bookmark is kept between CLI runs, so the
 *           first listing of a run is at least as fresh as the previous
 *           run's writes.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, utimesSync, existsSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fetchTrash, TRASH_PAGE_SIZE } from "../../src/commands/trash";
import { walkDir } from "../../src/commands/upload";
import { clampToSessionCap } from "../../src/sync/executor";
import {
    loadBookmark, saveBookmark, newerBookmark, isWellFormedBookmark, bookmarkStorePath, BOOKMARK_MAX_AGE_MS,
} from "../../src/bookmark-store";
import { DosyaClient } from "../../src/client";

describe("fetchTrash reads every page (M5)", () => {
    const file = (i: number) => ({ id: `file_${i}`, name: `f${i}`, size_bytes: 1, deleted_at: 1 });
    function fakeClient(total: number, withPagination = true) {
        const asked: number[] = [];
        const client = {
            async get(path: string) {
                const q = new URL(`https://x${path}`).searchParams;
                const page = Number(q.get("page"));
                const per = Number(q.get("per_page"));
                asked.push(page);
                const files = Array.from({ length: total }, (_, i) => file(i)).slice((page - 1) * per, page * per);
                return {
                    ok: true, files,
                    folders: page === 1 ? [{ id: "fld_1", name: "old", deleted_at: 1, file_count: 0, total_size_bytes: 0 }] : [],
                    ...(withPagination ? { pagination: { page, per_page: per, total_files: total, total_pages: Math.max(1, Math.ceil(total / per)) } } : {}),
                };
            },
        };
        return { client: client as any, asked };
    }

    it("collects 620 entries across two pages", async () => {
        const { client, asked } = fakeClient(620);
        const t = await fetchTrash(client, "ws");
        expect(t.files).toHaveLength(620);
        expect(new Set(t.files.map(f => f.id)).size).toBe(620);
        expect(t.folders).toHaveLength(1);
        expect(asked).toEqual([1, 2]);
    });

    it("stops after one request for a small trash", async () => {
        const { client, asked } = fakeClient(3);
        expect((await fetchTrash(client, "ws")).files).toHaveLength(3);
        expect(asked).toEqual([1]);
    });

    it("pages by short-page detection when the API sends no pagination", async () => {
        const { client, asked } = fakeClient(TRASH_PAGE_SIZE + 10, false);
        expect((await fetchTrash(client, "ws")).files).toHaveLength(TRASH_PAGE_SIZE + 10);
        expect(asked).toEqual([1, 2]);
    });

    it("stops when a server keeps repeating the same page", async () => {
        const client = { async get() { return { ok: true, files: [file(1)], folders: [], pagination: { total_pages: 99 } }; } };
        expect((await fetchTrash(client as any, "ws")).files).toHaveLength(1);
    });
});

describe("upload -r skips the CLI's own resume files (issue 10)", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "dosya-walk-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("leaves out .dosya-upload sidecars and their temp files", () => {
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "big.bin"), "x");
        writeFileSync(join(dir, "big.bin.dosya-upload"), "{}");
        writeFileSync(join(dir, "sub", "video.mp4.dosya-upload"), "{}");
        writeFileSync(join(dir, "sub", "video.mp4.dosya-upload.123.tmp"), "{}");
        writeFileSync(join(dir, "sub", "notes.txt"), "x");
        const { files, skipped } = walkDir(dir);
        expect(files.map(f => f.slice(dir.length + 1)).sort()).toEqual(["big.bin", join("sub", "notes.txt")]);
        expect(skipped).toEqual([]);
    });
});

describe("clampToSessionCap (issue 9)", () => {
    it("clamps to the workspace cap", () => {
        expect(clampToSessionCap(8, 5)).toBe(5);
        expect(clampToSessionCap(4, 5)).toBe(4);
    });
    it("treats 0, null and nonsense as no cap", () => {
        expect(clampToSessionCap(8, 0)).toBe(8);
        expect(clampToSessionCap(8, null)).toBe(8);
        expect(clampToSessionCap(8, undefined)).toBe(8);
        expect(clampToSessionCap(8, Number.NaN)).toBe(8);
    });
});

describe("D1 bookmark kept between runs", () => {
    const BASE = "https://api.dosya.dev";
    const BM1 = "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683";
    const BM2 = "00000085-0000024d-00000001-8e61117bf38d7adb71b934ebbf891683";
    let cfg: string;
    const prev = process.env.XDG_CONFIG_HOME;
    beforeEach(() => { cfg = mkdtempSync(join(tmpdir(), "dosya-bm-")); process.env.XDG_CONFIG_HOME = cfg; });
    afterEach(() => { rmSync(cfg, { recursive: true, force: true }); process.env.XDG_CONFIG_HOME = prev; });

    it("round-trips for the same API origin, owner-only", () => {
        saveBookmark(BASE, BM1);
        expect(loadBookmark(BASE)).toBe(BM1);
        expect(statSync(bookmarkStorePath()).mode & 0o777).toBe(0o600);
    });

    it("is not reused for another origin, or once it is old", () => {
        const now = Date.now();
        saveBookmark(BASE, BM1, now);
        expect(loadBookmark("https://api.example.com", now)).toBeNull();
        expect(loadBookmark(BASE, now + BOOKMARK_MAX_AGE_MS + 1)).toBeNull();
    });

    it("never stores or sends a malformed value", () => {
        saveBookmark(BASE, "zzzzzzzz");
        expect(loadBookmark(BASE)).toBeNull();
        expect(isWellFormedBookmark(BM1)).toBe(true);
        expect(isWellFormedBookmark("zzzzzzzz")).toBe(false);
    });

    it("keeps the newer of two bookmarks", () => {
        expect(newerBookmark(BM1, BM2)).toBe(BM2);
        expect(newerBookmark(BM2, BM1)).toBe(BM2);
        expect(newerBookmark(null, BM1)).toBe(BM1);
    });

    it("a persisting client starts from the saved bookmark; a plain one does not", () => {
        saveBookmark(BASE, BM1);
        expect(new DosyaClient(BASE, "dos_x", 1000, { persistBookmark: true }).bookmark).toBe(BM1);
        expect(new DosyaClient(BASE, "dos_x").bookmark).toBeNull();
    });

    it("a persisting client saves a newer bookmark from a response, and ignores an older one", async () => {
        const server = Bun.serve({
            port: 0,
            fetch(req) {
                const which = new URL(req.url).pathname === "/new" ? BM2 : BM1;
                return Response.json({ ok: true }, { headers: { "X-D1-Bookmark": which } });
            },
        });
        try {
            const base = `http://localhost:${server.port}`;
            const c = new DosyaClient(base, "dos_x", 5000, { persistBookmark: true });
            await c.request("/new");
            expect(loadBookmark(base)).toBe(BM2);
            await c.request("/old");
            expect(c.bookmark).toBe(BM2);
            expect(new DosyaClient(base, "dos_x", 5000, { persistBookmark: true }).bookmark).toBe(BM2);
        } finally {
            server.stop(true);
        }
    });
});

describe("D1 bookmark store across processes", () => {
    const bm = (n: number) => `00000000-00000000-00000000-${n.toString(16).padStart(32, "0")}`;
    const BASE = "https://api.dosya.dev";
    let home: string;
    const prev = process.env.XDG_CONFIG_HOME;
    beforeEach(() => { home = mkdtempSync(join(tmpdir(), "dosya-bm-cas-")); process.env.XDG_CONFIG_HOME = home; });
    afterEach(() => { rmSync(home, { recursive: true, force: true }); process.env.XDG_CONFIG_HOME = prev; });

    it("a late, older bookmark does not replace a newer one already saved", () => {
        expect(saveBookmark(BASE, bm(0x500))).toBe(true);
        expect(saveBookmark(BASE, bm(0x100))).toBe(false);
        expect(loadBookmark(BASE)).toBe(bm(0x500));
        expect(saveBookmark(BASE, bm(0x600))).toBe(true);
        expect(loadBookmark(BASE)).toBe(bm(0x600));
    });

    it("orders by characters, not by locale collation", () => {
        expect(newerBookmark(bm(0x9), bm(0xa))).toBe(bm(0xa));
        expect(newerBookmark("0000000a-00000000-00000000-0000000000000000", "00000009-ffffffff-ffffffff-ffffffffffffffff"))
            .toBe("0000000a-00000000-00000000-0000000000000000");
    });

    it("an expired newer bookmark does not pin the store", () => {
        const old = Date.now() - BOOKMARK_MAX_AGE_MS - 1000;
        saveBookmark(BASE, bm(0x900), old);
        expect(saveBookmark(BASE, bm(0x100))).toBe(true);
        expect(loadBookmark(BASE)).toBe(bm(0x100));
    });

    it("a lock left by a dead process does not block saving for long", () => {
        mkdirSync(dirname(bookmarkStorePath()), { recursive: true });
        writeFileSync(`${bookmarkStorePath()}.lock`, "");
        const past = new Date(Date.now() - 60_000);
        utimesSync(`${bookmarkStorePath()}.lock`, past, past);
        expect(saveBookmark(BASE, bm(0x42))).toBe(true);
        expect(existsSync(`${bookmarkStorePath()}.lock`)).toBe(false);
    });
});
