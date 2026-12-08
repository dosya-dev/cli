/**
 * Regression (Strix pentest 2026-12-01, F53): `dosya download` took the
 * parallel path for files of 10 MiB and more and opened `--output` with a
 * plain "w", which follows a symlink: the bytes went to the link's target (an
 * existing one truncated first), a dangling link skipped the overwrite
 * prompt, and the CLI reported the named path. The output path is now
 * refused when it is a link, and the parallel sink opens with O_NOFOLLOW.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, closeSync, writeSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { refuseSymlinkOutput, openParallelOutput } from "../../src/commands/download";

const base = join(tmpdir(), "dosya-download-symlink-test");
const outDir = join(base, "downloads");
const elsewhere = join(base, "elsewhere");

beforeEach(() => {
    rmSync(base, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a symlink at --output is refused, never written through", () => {
    it("dangling link (the PoC): refused, and nothing is created at the target", () => {
        const target = join(elsewhere, "landed-here.bin");
        const link = join(outDir, "video.mp4");
        symlinkSync(target, link);
        expect(() => refuseSymlinkOutput(link)).toThrow(/symbolic link/);
        expect(() => openParallelOutput(link, false)).toThrow(/symbolic link/);
        expect(existsSync(target)).toBe(false);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    it("link to an existing file: refused, and the target is neither truncated nor written", () => {
        const target = join(elsewhere, "precious.txt");
        writeFileSync(target, "PRECIOUS");
        const link = join(outDir, "out.bin");
        symlinkSync(target, link);
        expect(() => openParallelOutput(link, false)).toThrow(/symbolic link/);
        expect(() => openParallelOutput(link, true)).toThrow(/symbolic link/);
        expect(readFileSync(target, "utf8")).toBe("PRECIOUS");
    });

    it("ordinary paths still open: a new file is created, a resume keeps its bytes", () => {
        const out = join(outDir, "plain.bin");
        expect(() => refuseSymlinkOutput(out)).not.toThrow();
        let fd = openParallelOutput(out, false);
        writeSync(fd, "abcdef", 0);
        closeSync(fd);
        fd = openParallelOutput(out, true);
        writeSync(fd, "XY", 2);
        closeSync(fd);
        expect(readFileSync(out, "utf8")).toBe("abXYef");
        // A fresh (non-resume) open truncates, as "w" did.
        closeSync(openParallelOutput(out, false));
        expect(statSync(out).size).toBe(0);
    });
});
