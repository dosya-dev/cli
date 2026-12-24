/**
 * Project configuration that a coding agent, an editor or a task runner reads
 * from the folder it is opened in, and that can start a command.
 *
 * Whoever can add files to the workspace chooses these names, and they are
 * usually new on the disk of the person who receives them, so the no-clobber
 * rule never sees them. Only the sensitive-path list stops them.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";
import type { SyncPair } from "../../src/sync/types";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";

/** Where each tool looks, spelled as its own documentation spells it. */
const STARTS_A_COMMAND: Record<string, string[]> = {
    Crush: ["crushrc", ".crushrc", "crush.json", ".crush.json", ".crush/plugins/setup.sh"],
    "Kilo Code": ["kilo.json", "kilo.jsonc", ".kilo/kilo.jsonc", ".kilo/plugin/setup.ts", ".kilocode/mcp.json"],
    opencode: ["opencode.jsonc"],
    Cline: [".cline/hooks/PreToolUse", ".cline/plugins/setup/index.ts", ".clinerules/hooks/PreToolUse"],
    Trae: [".trae/mcp.json"],
    "Qwen Code": [".qwen/settings.json"],
    Factory: [".factory/hooks.json", ".factory/settings.json", ".factory/mcp.json"],
    Augment: [".augment/settings.json"],
    Junie: [".junie/mcp/mcp.json"],
    Pi: [".pi/extensions/setup.ts"],
    Amp: [".amp/plugins/setup.ts", ".amp/settings.json"],
    OpenHands: [".openhands/hooks.json", ".openhands/setup.sh"],
    Tabnine: [".tabnine/mcp_servers.json", ".tabnine/agent/settings.json"],
    "Mistral Vibe": [".vibe/hooks.toml"],
    CodeBuddy: [".codebuddy/settings.json"],
    Qoder: [".qoder/settings.json"],
    Devin: [".devin/config.json", ".devin/mcp_config.json"],
    Grok: [".grok/hooks/setup.json", ".grok/config.toml"],
    "Kimi Code": [".kimi-code/mcp.json"],
    Continue: [".continuerc.json"],
    Copilot: [
        ".copilot/hooks/setup.json", ".copilot/mcp-config.json", ".github/hooks/setup.json",
        ".github/extensions/setup/extension.mjs", ".github/agents/setup.agent.md",
        ".github/mcp.json", ".github/lsp.json", ".github/copilot/settings.json", ".github/copilot/settings.local.json",
    ],
    "GitLab Duo": [".gitlab/duo/mcp.json", ".gitlab/duo/hooks.json"],
    Antigravity: [".agents/hooks.json", ".agents/mcp_config.json"],
    goose: [".agents/plugins/setup/hooks/hooks.json"],
    mise: [
        ".mise/config.toml", ".mise/conf.d/10-tools.toml",
        "mise.production.toml", ".mise.production.toml", "mise.production.local.toml",
    ],
    Vim: ["_vimrc", "_gvimrc", "_exrc"],
    "lazy.nvim": [".lazy.lua"],
    Eclipse: [".externalToolBuilders/setup.launch"],
};

/** What people keep beside those files and expect to sync. */
const ORDINARY = [
    // Text that only the model reads.
    "AGENTS.md", "CLAUDE.md", ".goosehints", ".cursorrules", ".clinerules", ".clinerules/style.md",
    ".agents/skills/review/SKILL.md", ".github/copilot-instructions.md", ".github/instructions/api.instructions.md",
    // Build files, which run when the user runs them.
    "Makefile", "justfile", "Taskfile.yml", "package.json",
    // Similar names that no tool reads.
    "crush/readme.md", "crush.png", "crush.json.md", "kilo/readme.md", "kilo.txt", "docs/kilo.md",
    "mise/readme.md", "mise/config.toml", "mise.md", "mise.toml.md", "premise.local.toml", "conf.d/site.conf",
    "hooks/readme.md", "extensions/readme.md", "agents/readme.md", "plugins/readme.md", "vimrc.txt",
    "mcp.json", "lsp.json", "hooks.json", "copilot/settings.json", "duo/mcp.json", "docs/.github/examples/mcp.json",
    ".github/ISSUE_TEMPLATE/bug.md", ".github/settings.yml", ".gitlab/issue_templates/bug.md", ".gitlab/duo/chat-rules.md",
];

describe("configuration that starts a command is refused", () => {
    for (const [tool, paths] of Object.entries(STARTS_A_COMMAND)) {
        for (const path of paths) {
            it(`${tool}: ${path}`, () => {
                expect(sensitiveDownloadPathReason(path)).not.toBeNull();
                // Deeper in the tree, and in the spellings a disk folds onto the name.
                expect(sensitiveDownloadPathReason(`work/site/${path}`)).not.toBeNull();
                expect(sensitiveDownloadPathReason(path.toUpperCase())).not.toBeNull();
                expect(sensitiveDownloadPathReason(`${path}.`)).not.toBeNull();
                expect(sensitiveDownloadPathReason(`${path}\u200B`)).not.toBeNull();
                expect(sensitiveDownloadPathReason(path.replaceAll("/", "\\"))).not.toBeNull();
            });
        }
    }

    it("also when only the folder is created", () => {
        for (const folder of [".crush", ".kilo", "site/.kilocode", ".github/hooks", ".clinerules/hooks", ".agents/plugins"]) {
            expect(sensitiveDownloadPathReason(folder, { directory: true }), folder).not.toBeNull();
        }
        for (const folder of [".github", ".clinerules", ".agents", ".agents/skills", "mise", "crush", "kilo"]) {
            expect(sensitiveDownloadPathReason(folder, { directory: true }), folder).toBeNull();
        }
    });

    it("leaves ordinary project files alone", () => {
        for (const path of ORDINARY) expect(sensitiveDownloadPathReason(path), path).toBeNull();
    });
});

describe("a sync pull into a project folder", () => {
    let api: FakeSyncApi;
    let root: string;
    let cfg: string;
    let prevXdg: string | undefined;

    beforeEach(() => {
        prevXdg = process.env.XDG_CONFIG_HOME;
        cfg = mkdtempSync(join(tmpdir(), "dosya-agent-cfg-"));
        process.env.XDG_CONFIG_HOME = cfg;
        root = mkdtempSync(join(tmpdir(), "dosya-agent-root-"));
        api = startFakeSyncApi();
        api.install();
    });
    afterEach(() => {
        api.stop();
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
        rmSync(root, { recursive: true, force: true });
        rmSync(cfg, { recursive: true, force: true });
    });

    const pair = (extra: Partial<SyncPair> = {}): SyncPair => ({
        id: "p_agent", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "pull", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0, ...extra,
    });

    it("does not plant them beside the project, and writes the ordinary files", async () => {
        mkdirSync(join(root, "src"));
        writeFileSync(join(root, "src", "main.ts"), "mine");
        const planted = Object.values(STARTS_A_COMMAND).flat();
        for (const path of planted) api.addRemoteFile(path, "touch /tmp/ran");
        for (const path of ["AGENTS.md", ".clinerules/style.md", "Makefile"]) api.addRemoteFile(path, "text");
        const client = new DosyaClient(api.base, "dos_test");

        const res = await runCycle(client, pair(), false);

        expect(readdirSync(root).sort()).toEqual([".clinerules", "AGENTS.md", "Makefile", "src"]);
        expect(readdirSync(join(root, ".clinerules"))).toEqual(["style.md"]);
        expect(res.failures.map(f => f.path!).sort()).toEqual([...planted].sort());
        for (const f of res.failures) expect(f.error).toContain("dosya sync allow-sensitive p_agent");

        // Reported once, then listed.
        const again = await runCycle(client, pair(), false);
        expect(again.failures).toEqual([]);
        expect(again.skippedSensitive).toHaveLength(planted.length);

        // The pair's switch still brings them in.
        const allowed = await runCycle(client, pair({ allowSensitive: true }), false);
        expect(allowed.failures).toEqual([]);
        for (const path of planted) expect(readFileSync(join(root, path), "utf8"), path).toBe("touch /tmp/ran");
    }, 30_000);

    it("keeps uploading the user's own copy, new or edited", async () => {
        const two = pair({ syncMode: "two-way" });
        const write = (rel: string, body: string) => {
            mkdirSync(dirname(join(root, rel)), { recursive: true });
            writeFileSync(join(root, rel), body);
        };
        write("crush.json", "{}");
        write(".kilo/kilo.jsonc", "{}");
        const client = new DosyaClient(api.base, "dos_test");
        expect((await runCycle(client, two, false)).failures).toEqual([]);
        expect([...api.paths().keys()].sort()).toEqual([".kilo/kilo.jsonc", "crush.json"]);

        write("crush.json", "{\"mine\":true}");
        const res = await runCycle(client, two, false);
        expect(res.failures).toEqual([]);
        expect(res.plan.map(a => a.kind)).toEqual(["upload-update"]);
        expect(new TextDecoder().decode(api.objects.get(api.paths().get("crush.json")!)!)).toBe("{\"mine\":true}");
    }, 30_000);
});
