/**
 * Our own files next to a file of somebody's: the part of a download, its
 * resume state, a conflicted copy. They have its name and a little more, and a
 * name that is as long as a disk allows left no room for that.
 */
import { describe, it, expect } from "bun:test";
import { closeSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { nameWithEnding, nameWithTag } from "../../src/file-name";
import { openExclusiveTemp } from "../../src/sync/safe-path";
import { partPathFor, saveState } from "../../src/commands/download";

const bytes = (s: string) => Buffer.byteLength(s);

describe("a name with an ending", () => {
    it("is only added to while there is room", () => {
        expect(nameWithEnding("/a/b.txt", ".dosya-part")).toBe("/a/b.txt.dosya-part");
        const fits = "x".repeat(255 - ".dosya-part".length);
        expect(nameWithEnding(`/a/${fits}`, ".dosya-part")).toBe(`/a/${fits}.dosya-part`);
    });
    it("is cut to what the system allows, between characters, and keeps the ending", () => {
        for (const [platform, size] of [["linux", bytes], ["darwin", (s: string) => s.length], ["win32", (s: string) => s.length]] as const) {
            for (const char of ["x", "ş", "e\u0301", "😀", "👨‍👩‍👧"]) {
                const name = char.repeat(Math.floor(255 / size(char)));
                const out = nameWithEnding(name, ".dosya-partial", platform);
                expect(size(out)).toBeLessThanOrEqual(255);
                expect(size(out)).toBeGreaterThan(200);
                expect(out).toEndWith(".dosya-partial");
                expect(out.slice(0, out.lastIndexOf("~")).replaceAll(char, "")).toBe("");
            }
        }
    });
    it("differs for two long names that start the same", () => {
        const start = "x".repeat(250);
        expect(nameWithEnding(`${start}1.txt`, ".dosya-part")).not.toBe(nameWithEnding(`${start}2.txt`, ".dosya-part"));
        expect(nameWithEnding(`${start}1.txt`, ".dosya-part")).toBe(nameWithEnding(`${start}1.txt`, ".dosya-part"));
    });
});

describe("a name with a tag", () => {
    it("keeps the file type of a long name", () => {
        const out = nameWithTag(`${"ş".repeat(123)}.docx`, "conflicted copy", "linux");
        expect(out).toMatch(/^ş+ \(conflicted copy\)\.docx$/);
        expect(bytes(out)).toBeLessThanOrEqual(255);
    });
    it("does not take the end of a sentence for one", () => {
        const out = nameWithTag(`Mr. ${"word ".repeat(50)}`, "conflicted copy", "linux");
        expect(out).toMatch(/^Mr\. word .* \(conflicted copy\)$/);
        expect(bytes(out)).toBeLessThanOrEqual(255);
        expect(nameWithTag("Mr. and Mrs. Smith go to a very long lunch in town", "conflicted copy")).toBe("Mr. and Mrs (conflicted copy). Smith go to a very long lunch in town");
    });
});

it("the files of a download can be made for the longest name there is", () => {
    const dir = mkdtempSync(join(tmpdir(), "dosya-long-"));
    try {
        const target = join(dir, `${"n".repeat(251)}.txt`);
        writeFileSync(target, "");
        writeFileSync(partPathFor(target), "");
        const temp = openExclusiveTemp(target);
        closeSync(temp.fd);
        const second = openExclusiveTemp(target); // the first name is taken
        closeSync(second.fd);
        saveState(target, {} as Parameters<typeof saveState>[1]);
        const names = readdirSync(dir);
        expect(names.length).toBe(5);
        expect(names.filter(n => n.endsWith(".dosya-download")).length).toBe(1);
        expect(names.filter(n => n.endsWith(".dosya-partial")).length).toBe(2);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
