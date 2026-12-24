/**
 * Which renames on the server a protected file may follow: those that only
 * take it along with the folder around it. Judged by the names alone, so the
 * Windows paths can be checked on any computer.
 */
import { describe, it, expect } from "bun:test";
import { movesWithItsFolder } from "../../src/sync/sensitive-path";

const HOME = "/home/me";
const WINDOWS_HOME = "C:\\Users\\me";
const moves = (from: string, to: string, root = "/home/me/Synced", homes = [HOME]) => movesWithItsFolder(root, from, to, homes);

describe("a protected file that moves with its folder", () => {
    it.each([
        ["Notes/.obsidian/plugins/x/main.js", "Wiki/.obsidian/plugins/x/main.js"],
        [".obsidian/plugins/x/main.js", "Wiki/.obsidian/plugins/x/main.js"],
        ["Wiki/.obsidian/plugins/x/main.js", ".obsidian/plugins/x/main.js"],
        ["Notes/.obsidian/community-plugins.json", "a/b/c/.obsidian/community-plugins.json"],
        ["Notes/.obsidian-mobile/plugins/x/main.js", "Wiki/.obsidian-mobile/plugins/x/main.js"],
        ["Graph/logseq/custom.js", "Notes/logseq/custom.js"],
        ["a/.env", "b/.env"],
        ["old/.vscode/settings.json", "new/.vscode/settings.json"],
        ["a/node/.env.production", "a/web/.env.production"],
        ["old/.config/app/.vscode/x.json", "new/.config/app/.vscode/x.json"],
        // Out of a protected folder, with a name that is protected by itself.
        [".config/app/.env", "backup/app/.env"],
        ["Übung/.env", "U\u0308bung 2/.env"],
        ["old/.vscode/Ü.json", "new/.vscode/U\u0308.json"], // one name, written in two ways
    ])("%s may follow to %s", (from, to) => {
        expect(moves(from, to)).toBe(true);
        expect(moves(from.replaceAll("/", "\\"), to.replaceAll("/", "\\"))).toBe(true);
    });

    it.each([
        ["notes.txt", ".bashrc"],
        ["x/main.js", ".obsidian/plugins/x/main.js"],
        [".obsidian/plugins/a/main.js", ".obsidian/plugins/b/main.js"],
        ["Notes/.obsidian/plugins/a/main.js", "Wiki/.obsidian/plugins/b/main.js"],
        [".obsidian/plugins/x/data.json", ".obsidian/plugins/x/main.js"],
        // From a folder the app does not read, or reads for another purpose.
        [".obsidian-old/plugins/x/main.js", ".obsidian/plugins/x/main.js"],
        ["obsidian/plugins/x/main.js", ".obsidian/plugins/x/main.js"],
        [".vscode/backup/tasks.json", ".vscode/tasks.json"],
        ["a/.env", "a/.config/app/.env"],
        [".github/old/ci.yml", ".github/workflows/ci.yml"],
        [".env.example", ".env"],
        ["a/.ENV", "b/.env"],
        // Not to a protected place at all: judged by the ordinary rule.
        ["a/.env", "b/env.txt"],
        // A short name can stand for another folder where it arrives.
        ["old/VSCODE~1/x.json", "new/VSCODE~1/x.json"],
        ["old/.vscode/x.json", "NEW~1/.vscode/x.json"],
        ["", ".env"],
        [".env", ""],
    ])("%s does not follow to %s", (from, to) => {
        expect(moves(from, to)).toBe(false);
    });

    it("never when the synced folder is a protected place, or the first half of one", () => {
        expect(moves("nvim/init.lua", "vim/init.lua", "/home/me/.config")).toBe(false);
        expect(moves("a/.env", "b/.env", "/home/me/.config")).toBe(false);
        expect(moves("workflows/ci.yml", "workflows/release.yml", "/home/me/site/.github")).toBe(false);
        expect(moves("plugins/a/.env", "plugins/b/.env", "/home/me/Vault/.obsidian")).toBe(false);
    });

    it("never into the home folder or a folder above it, where programs read the file unasked", () => {
        for (const [root, to] of [["/home/me", ".bashrc"], ["/home", "me/.bashrc"], ["/", "home/me/.bashrc"], ["/home/me/", ".bashrc"], ["/", ".bashrc"], ["/HOME/Me", ".bashrc"]]) {
            expect(moves("backup/.bashrc", to, root), `${root} + ${to}`).toBe(false);
        }
        for (const [root, to] of [[WINDOWS_HOME, ".ssh/config"], ["C:\\Users", "Me\\.ssh\\config"], ["c:/", "users/me/.ssh/config"]]) {
            expect(moves("backup/.ssh/config", to, root, [WINDOWS_HOME]), `${root} + ${to}`).toBe(false);
        }
        // Below it, and beside it, a project moves as before.
        expect(moves("code/a/.env", "code/b/.env", "/home/me")).toBe(true);
        expect(moves("old/.env", "new/.env", "/home/me2")).toBe(true);
        expect(moves("code\\a\\.env", "code\\b\\.env", WINDOWS_HOME, [WINDOWS_HOME])).toBe(true);
    });

    it("never into the folder PowerShell loads from on Windows", () => {
        const oneDrive = "C:\\Users\\me\\OneDrive";
        for (const [root, from, to] of [
            [`${oneDrive}\\Dokumente`, "backup/PowerShell/Modules/x/x.psm1", "PowerShell/Modules/x/x.psm1"],
            [oneDrive, "backup/PowerShell/Modules/x/x.psm1", "Dokumente/PowerShell/Modules/x/x.psm1"],
            [oneDrive, "backup/WindowsPowerShell/Modules/x/x.psm1", "Documents/WindowsPowerShell/Modules/x/x.psm1"],
            [oneDrive, "backup/Microsoft.PowerShell_profile.ps1", "Documents/PowerShell/Microsoft.PowerShell_profile.ps1"],
        ]) {
            expect(moves(from, to, root, [WINDOWS_HOME]), to).toBe(false);
        }
        expect(moves("old/PowerShell/Modules/x/x.psm1", "new/PowerShell/Modules/x/x.psm1", "D:\\Work", [WINDOWS_HOME])).toBe(true);
    });
});
