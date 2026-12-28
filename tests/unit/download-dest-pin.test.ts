import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, symlinkSync, rmSync, readdirSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pinOutputDir, unpinOutputDir, assertOutputDirPinned, DestinationChangedError } from "../../src/sync/pinned-dest";
import { saveState } from "../../src/commands/download";

/**
 * The single-file and --zip download doors write their output, temp, part and
 * sidecar by path. Their checks all ran before the presigned-URL and content
 * waits, so a local peer who could rename the destination folder swapped it
 * for a symbolic link during the fetch and the writes followed the link
 * outside the chosen folder (bounty report 2026-12-27). Both doors now pin
 * the output's folder before any network wait, and every sink rechecks it.
 */

const posix = process.platform !== "win32";
let base: string;

beforeEach(() => { base = mkdtempSync(join(tmpdir(), "dosya-dest-pin-")); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

function setup() {
    const shared = join(base, "shared");
    const sub = join(shared, "sub");
    const outside = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "victim.txt"), "ORIGINAL\n", { mode: 0o600 });
    const out = join(sub, "victim.txt");
    const swap = () => { renameSync(sub, join(shared, "sub.saved")); symlinkSync(outside, sub); };
    return { sub, outside, out, swap };
}

describe.if(posix)("download output folders pinned by path", () => {
    it("passes while the folder is the one that was checked", () => {
        const { out } = setup();
        pinOutputDir(out);
        try {
            expect(() => assertOutputDirPinned(out)).not.toThrow();
            expect(() => assertOutputDirPinned(`${out}.dosya-part`)).not.toThrow();
        } finally {
            unpinOutputDir(out);
        }
    });

    it("refuses every sink after the folder is swapped for a link", () => {
        const { out, swap } = setup();
        pinOutputDir(out);
        try {
            swap(); // what the peer does during the presigned/content wait
            expect(() => assertOutputDirPinned(out)).toThrow(DestinationChangedError);
            expect(() => assertOutputDirPinned(`${out}.dosya-part`)).toThrow(DestinationChangedError);
        } finally {
            unpinOutputDir(out);
        }
    });

    it("saveState writes no sidecar through the swapped folder", () => {
        const { out, outside, swap } = setup();
        pinOutputDir(out);
        try {
            swap();
            saveState(out, { fileId: "f", totalSize: 1, outputPath: out, connections: 1, segments: [], etag: null, version: null } as never);
            // Nothing new landed in the outside folder.
            expect(readdirSync(outside).sort()).toEqual(["victim.txt"]);
        } finally {
            unpinOutputDir(out);
        }
    });

    it("a folder nothing pinned reads as before", () => {
        const { out, swap } = setup();
        swap();
        expect(() => assertOutputDirPinned(out)).not.toThrow();
        expect(existsSync(out)).toBe(true);
    });
});
