import { describe, expect, it } from "bun:test";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";

/**
 * Bounty report 2026-12-18 (ms10): on FAT32, and on NTFS volumes that keep
 * 8.3 names, `VSCODE~1` opens `.vscode`. An alias-shaped segment is refused,
 * whatever long name it might stand for.
 */
describe("short (8.3) name aliases", () => {
    it.each([
        "VSCODE~1/tasks.json",
        "GITHUB~1/WORKFL~1/ci.yml",
        "SSH~1/authorized_keys",
        "proj/HUSKY~1/pre-commit",
        "BASHRC~1",
        "GITCON~1",
        "MICROS~1.PS1",
        "vscode~1/tasks.json",
        "VS1A2B~1/tasks.json",
        "VSCODE~1./tasks.json",
    ])("refuses %s", (path) => {
        expect(sensitiveDownloadPathReason(path)).not.toBeNull();
    });

    it("refuses an alias folder about to be created", () => {
        expect(sensitiveDownloadPathReason("CLAUDE~1", { directory: true })).not.toBeNull();
    });

    it.each([
        "notes~draft.txt",
        "backup~old/report.pdf",
        "file~1234567.txt",
        "longername~1.txt",
        "report~1.json5",
        "~1/readme.md",
        "photos/IMG_0001.JPG",
        "a~b~1.txt",
    ])("leaves %s alone", (path) => {
        expect(sensitiveDownloadPathReason(path)).toBeNull();
    });
});
