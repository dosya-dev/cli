/**
 * Bounty reports 2026-12-20 (second batch):
 *  - ct_cHla: `dosya upgrade` wrote "<binary>.tmp" by path, so a planted
 *    symlink at that name had its target overwritten and made 0755;
 *  - ct_vfuR: CONIN$ / CONOUT$ (the Windows console devices) passed the
 *    local path guard.
 */
import { describe, it, expect } from "bun:test";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeNewBinaryTemp } from "../../src/commands/upgrade";
import { isSafeLocalRelPath, unsafeLocalPathReason } from "../../src/sync/safe-path";

describe("upgrade temp file", () => {
    it("never writes through the old fixed .tmp name, uses a fresh regular file, mode 0755", () => {
        const dir = mkdtempSync(join(tmpdir(), "dosya-upg-"));
        try {
            const binary = join(dir, "dosya");
            const victim = join(dir, "victim");
            writeFileSync(binary, "OLD");
            writeFileSync(victim, "SECRET", { mode: 0o600 });
            symlinkSync(victim, `${binary}.tmp`);

            const tmp = writeNewBinaryTemp(binary, new TextEncoder().encode("NEW"));
            expect(tmp).not.toBe(`${binary}.tmp`);
            expect(tmp.startsWith(`${binary}.`)).toBe(true);
            expect(lstatSync(tmp).isSymbolicLink()).toBe(false);
            expect(readFileSync(tmp, "utf8")).toBe("NEW");
            if (process.platform !== "win32") expect(statSync(tmp).mode & 0o777).toBe(0o755);
            expect(readFileSync(victim, "utf8")).toBe("SECRET");
            if (process.platform !== "win32") expect(statSync(victim).mode & 0o777).toBe(0o600);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("two writes get two names, and an existing name is refused, not reused", () => {
        const dir = mkdtempSync(join(tmpdir(), "dosya-upg-"));
        try {
            const binary = join(dir, "dosya");
            const a = writeNewBinaryTemp(binary, new Uint8Array([1]));
            const b = writeNewBinaryTemp(binary, new Uint8Array([2]));
            expect(a).not.toBe(b);
            expect(readdirSync(dir).length).toBe(2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("Windows console device names", () => {
    for (const name of ["CONIN$", "conout$", "CONOUT$.txt", "sub/CONIN$", "COM0", "lpt0.log"]) {
        it(`refuses ${name} on win32`, () => {
            expect(isSafeLocalRelPath(name, "win32")).toBe(false);
            expect(unsafeLocalPathReason(name, "win32")).toContain("reserved Windows device name");
        });
    }
    it("leaves look-alikes and POSIX alone", () => {
        expect(isSafeLocalRelPath("CONIN", "win32")).toBe(true);
        expect(isSafeLocalRelPath("conout$x", "win32")).toBe(true);
        expect(isSafeLocalRelPath("CONIN$", "linux")).toBe(true);
    });
});
