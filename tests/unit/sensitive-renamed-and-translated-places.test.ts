/**
 * The places programs load code from do not have one name everywhere. Obsidian
 * lets people pick another settings folder, a Logseq graph can bring a script
 * of its own, and OneDrive keeps the documents folder of a Windows that is not
 * English under its translated name.
 */
import { describe, it, expect } from "bun:test";
import { sensitiveDownloadPathReason, sensitiveRootReason, sensitiveStraddleReason } from "../../src/sync/sensitive-path";

/** The verdict on `path` below `root`, by name alone. */
const reason = (path: string, root = "/home/me/Synced") =>
    sensitiveRootReason(root) ?? sensitiveDownloadPathReason(path) ?? sensitiveStraddleReason(root, path);

describe("an Obsidian settings folder with another name", () => {
    it.each([
        ".obsidian-mobile/plugins/calendar/main.js",
        ".obsidian-mobile/community-plugins.json",
        ".obsidian.work/plugins/calendar/main.js",
        "Notes/.obsidian_phone/plugins/calendar/data.json",
        ".Obsidian-Desktop/Plugins/calendar/main.js",
        ".obsidian\u200B-mobile/plugins/calendar/main.js",
    ])("refuses %s", path => {
        expect(reason(path)).not.toBeNull();
    });

    it("counts when the synced folder is that folder", () => {
        expect(reason("plugins/calendar/main.js", "/home/me/Vault/.obsidian-mobile")).not.toBeNull();
        expect(reason("community-plugins.json", "/home/me/Vault/.obsidian-mobile")).not.toBeNull();
        expect(reason("main.js", "/home/me/Vault/.obsidian-mobile/plugins/calendar")).not.toBeNull();
        expect(reason("app.json", "/home/me/Vault/.obsidian-mobile")).toBeNull();
    });

    it.each([
        ".obsidian-mobile/app.json", ".obsidian-mobile/hotkeys.json", ".obsidian-mobile/themes/Minimal/theme.css",
        ".obsidian-mobile/snippets/wide.css", ".obsidian.vimrc", ".obsidianignore", "obsidian-mobile/plugins/calendar/main.js",
        "my.obsidian/plugins/calendar/main.js", ".obsidian-mobile/backup/community-plugins.json",
    ])("leaves %s alone", path => {
        expect(reason(path)).toBeNull();
    });

    it("takes no protection from a file that only begins like the folder", () => {
        expect(reason(".obsidian.code-workspace")).not.toBeNull();
        expect(reason(".obsidian_profile.ps1")).not.toBeNull();
        expect(reason(".obsidian-mobile/.vscode/tasks.json")).not.toBeNull();
    });
});

describe("the script of a Logseq graph", () => {
    it.each(["logseq/custom.js", "Graph/logseq/custom.js", "Notes/Graph/Logseq/Custom.js"])("refuses %s", path => {
        expect(reason(path)).not.toBeNull();
    });

    it.each([
        // The rest of a graph.
        "logseq/config.edn", "logseq/custom.css", "logseq/pages-metadata.edn", "journals/2026_12_23.md", "pages/custom.js.md",
        // A folder of that name in a software project, and a script of that name anywhere else.
        "src/logseq/index.js", "src/logseq/client/custom.js", "logseq/package.json", "custom.js", "src/custom.js", "logseq-tools/custom.js",
    ])("leaves %s alone", path => {
        expect(reason(path)).toBeNull();
    });
});

describe("the PowerShell folder of a Windows that is not English", () => {
    const FOLDERS = [
        "C:\\Users\\me\\Documents", "C:\\Users\\me\\OneDrive\\Documents", "C:\\Users\\me\\OneDrive\\Dokumente",
        "C:\\Users\\me\\OneDrive - Firma GmbH\\Dokumente", "C:\\Users\\me\\OneDrive\\Belgeler", "C:\\Users\\me\\OneDrive\\Documentos",
        "C:\\Users\\me\\OneDrive\\Documenti", "D:\\OneDrive\\Документы", "C:/Users/me/OneDrive/ドキュメント", "C:\\Users\\me\\OneDrive\\DOKUMENTE",
        "\\\\server\\homes\\me\\Dokumente",
    ];
    it.each(FOLDERS)("refuses modules when the synced folder is PowerShell in %s", folder => {
        for (const sep of ["\\", "/"]) {
            expect(reason("Modules/tools/tools.psm1", `${folder}${sep}PowerShell`)).not.toBeNull();
            expect(reason("Modules/tools/tools.psm1", `${folder}${sep}powershell${sep}`)).not.toBeNull();
        }
        expect(reason("readme.md", `${folder}\\PowerShell`)).toBeNull();
        expect(reason("PowerShell/Modules/tools/tools.psm1", folder)).not.toBeNull();
    });

    it.each([
        "C:\\Users\\me\\source\\powershell", "C:\\src\\PowerShell", "C:\\Users\\me\\OneDrive\\Projekte\\powershell",
        "C:\\Users\\me\\Dokumente\\tools\\powershell", "C:\\Users\\me\\Meine Dokumente 2\\powershell",
        "/home/me/powershell", "/Users/me/Documents/powershell", "/home/me/Dokumente/powershell",
    ])("a project at %s keeps its Modules folder", root => {
        expect(reason("Modules/tools/tools.psm1", root)).toBeNull();
    });
});
