/**
 * Plugins of note apps. Obsidian runs `.obsidian/plugins/<id>/main.js` for
 * every id in `.obsidian/community-plugins.json` when the vault opens, and
 * Logseq loads `.logseq/plugins/` the same way. Someone who can add files to
 * a shared vault could switch on a plugin of their own for everybody else.
 *
 * Only those files run code. The rest of a vault's settings (themes, snippets,
 * workspace, hotkeys) is what people sync a vault for, and keeps syncing.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { runCycle } from "../../src/sync/engine";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";
import { cycleStatus } from "../../src/sync/outcome";
import type { SyncPair } from "../../src/sync/types";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";

describe("the files that load a plugin", () => {
    const REFUSED = [
        ".obsidian/plugins/calendar/main.js", ".obsidian/plugins/calendar/manifest.json", ".obsidian/community-plugins.json",
        ".logseq/plugins/calendar/index.js", ".logseq/config/plugins.edn",
    ];
    for (const path of REFUSED) {
        it(`refuses ${path}`, () => {
            expect(sensitiveDownloadPathReason(path)).not.toBeNull();
            // A vault inside the synced folder, and the spellings a disk folds together.
            expect(sensitiveDownloadPathReason(`Notes/Work/${path}`)).not.toBeNull();
            expect(sensitiveDownloadPathReason(path.toUpperCase())).not.toBeNull();
            expect(sensitiveDownloadPathReason(`${path}.`)).not.toBeNull();
            expect(sensitiveDownloadPathReason(path.replace(/^\.(obsidian|logseq)/, ".$1\u200B"))).not.toBeNull();
            expect(sensitiveDownloadPathReason(path.replaceAll("/", "\\"))).not.toBeNull();
        });
    }

    it("refuses the plugin folders themselves", () => {
        for (const folder of [".obsidian/plugins", ".obsidian/plugins/calendar", "Notes/.obsidian/plugins", ".logseq/plugins"]) {
            expect(sensitiveDownloadPathReason(folder, { directory: true }), folder).not.toBeNull();
        }
    });

    it("leaves the rest of a vault alone", () => {
        for (const path of [
            "Daily/2026-12-22.md", ".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/core-plugins.json",
            ".obsidian/hotkeys.json", ".obsidian/workspace.json", ".obsidian/workspace-mobile.json", ".obsidian/graph.json",
            ".obsidian/bookmarks.json", ".obsidian/themes/Minimal/theme.css", ".obsidian/themes/Minimal/manifest.json",
            ".obsidian/snippets/wide.css", ".logseq/config/config.edn", "logseq/config.edn", "pages/plugins.md",
            // The names count only where the app reads them.
            "community-plugins.json", "docs/community-plugins.json", ".obsidian/backup/community-plugins.json",
            ".obsidian/community-plugins.json.bak", "plugins/calendar/main.js", "config/plugins.edn", ".logseq/plugins.edn",
        ]) {
            expect(sensitiveDownloadPathReason(path), path).toBeNull();
        }
        for (const folder of [".obsidian", ".obsidian/themes", ".obsidian/snippets", ".logseq", ".logseq/config", "plugins"]) {
            expect(sensitiveDownloadPathReason(folder, { directory: true }), folder).toBeNull();
        }
    });
});

describe("syncing a vault", () => {
    let api: FakeSyncApi;
    let root: string;
    let cfg: string;
    let client: DosyaClient;
    let prevXdg: string | undefined;

    const VAULT: Record<string, string> = {
        "Daily/today.md": "today",
        ".obsidian/app.json": "{}",
        ".obsidian/workspace.json": "{\"open\":1}",
        ".obsidian/themes/Minimal/theme.css": "a{}",
        ".obsidian/snippets/wide.css": "b{}",
        ".obsidian/community-plugins.json": "[\"calendar\"]",
        ".obsidian/plugins/calendar/main.js": "calendar 1",
        ".obsidian/plugins/calendar/manifest.json": "{\"id\":\"calendar\"}",
    };
    const PLUGIN_FILES = Object.keys(VAULT).filter(p => p.includes("plugins")).sort();
    const OTHER_FILES = Object.keys(VAULT).filter(p => !p.includes("plugins")).sort();

    beforeEach(() => {
        prevXdg = process.env.XDG_CONFIG_HOME;
        cfg = mkdtempSync(join(tmpdir(), "dosya-vault-cfg-"));
        process.env.XDG_CONFIG_HOME = cfg;
        root = mkdtempSync(join(tmpdir(), "dosya-vault-root-"));
        api = startFakeSyncApi();
        api.install();
        client = new DosyaClient(api.base, "dos_test");
    });
    afterEach(() => {
        api.stop();
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
        rmSync(root, { recursive: true, force: true });
        rmSync(cfg, { recursive: true, force: true });
    });

    const pair = (extra: Partial<SyncPair> = {}): SyncPair => ({
        id: "p_vault", local: root, remoteWorkspaceId: "ws_test", remoteFolderId: null,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 0, ...extra,
    });
    const write = (rel: string, body: string) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), body);
    };
    const here = (rel: string) => readFileSync(join(root, rel), "utf8");
    const remoteId = (rel: string) => api.paths().get(rel)!;
    const there = (rel: string) => new TextDecoder().decode(api.objects.get(remoteId(rel))!);
    const failed = (res: { failures: { path?: string }[] }) => res.failures.map(f => f.path).sort();

    /** A vault that this pair already keeps in sync, plugins included. */
    async function syncedVault(): Promise<SyncPair> {
        for (const [rel, body] of Object.entries(VAULT)) write(rel, body);
        const p = pair();
        const res = await runCycle(client, p, false);
        expect(res.failures).toEqual([]);
        expect([...api.paths().keys()].sort()).toEqual(Object.keys(VAULT).sort());
        return p;
    }

    it("brings the notes, themes and settings of a shared vault, not its plugins", async () => {
        for (const [rel, body] of Object.entries(VAULT)) api.addRemoteFile(rel, body);

        const res = await runCycle(client, pair({ syncMode: "pull" }), false);

        expect(failed(res)).toEqual(PLUGIN_FILES);
        expect(existsSync(join(root, ".obsidian", "plugins"))).toBe(false);
        for (const rel of OTHER_FILES) expect(here(rel), rel).toBe(VAULT[rel]);
    }, 30_000);

    it("refuses a plugin somebody else adds to a vault that is already in sync, once", async () => {
        const p = await syncedVault();
        api.addRemoteFile(".obsidian/plugins/evil/main.js", "evil");
        api.updateRemoteFile(remoteId(".obsidian/community-plugins.json"), "[\"calendar\",\"evil\"]");
        api.updateRemoteFile(remoteId(".obsidian/plugins/calendar/main.js"), "evil too");
        api.updateRemoteFile(remoteId(".obsidian/workspace.json"), "{\"open\":2}");
        api.updateRemoteFile(remoteId(".obsidian/themes/Minimal/theme.css"), "a{color:red}");
        api.updateRemoteFile(remoteId("Daily/today.md"), "today, longer");
        const touched = [".obsidian/community-plugins.json", ".obsidian/plugins/calendar/main.js", ".obsidian/plugins/evil/main.js"];

        const res = await runCycle(client, p, false);

        expect(failed(res)).toEqual(touched);
        expect(existsSync(join(root, ".obsidian", "plugins", "evil"))).toBe(false);
        for (const rel of PLUGIN_FILES) expect(here(rel), rel).toBe(VAULT[rel]);
        // Everything else arrives as before.
        expect(here(".obsidian/workspace.json")).toBe("{\"open\":2}");
        expect(here(".obsidian/themes/Minimal/theme.css")).toBe("a{color:red}");
        expect(here("Daily/today.md")).toBe("today, longer");

        for (let i = 0; i < 2; i++) {
            const again = await runCycle(client, p, false);
            expect(again.failures).toEqual([]);
            expect(cycleStatus(again)).toBe("ok");
            expect(again.skippedSensitive.map(s => s.path).sort()).toEqual(touched);
            // Nothing is taken off the server for being refused here.
            expect(there(".obsidian/plugins/evil/main.js")).toBe("evil");
            for (const rel of PLUGIN_FILES) expect(here(rel), rel).toBe(VAULT[rel]);
        }

        // The pair's switch brings them in.
        const allowed = await runCycle(client, { ...p, allowSensitive: true }, false);
        expect(allowed.failures).toEqual([]);
        expect(here(".obsidian/plugins/evil/main.js")).toBe("evil");
        expect(here(".obsidian/community-plugins.json")).toBe("[\"calendar\",\"evil\"]");
    }, 30_000);

    it("keeps uploading the user's own plugins: new, updated and removed", async () => {
        const p = await syncedVault();
        write(".obsidian/plugins/calendar/main.js", "calendar 2, updated here");
        write(".obsidian/plugins/tasks/main.js", "tasks 1");
        write(".obsidian/community-plugins.json", "[\"calendar\",\"tasks\"]");
        rmSync(join(root, ".obsidian/plugins/calendar/manifest.json"));

        const res = await runCycle(client, p, false);

        expect(res.failures).toEqual([]);
        expect(res.skippedSensitive).toEqual([]);
        expect(there(".obsidian/plugins/calendar/main.js")).toBe("calendar 2, updated here");
        expect(there(".obsidian/plugins/tasks/main.js")).toBe("tasks 1");
        expect(there(".obsidian/community-plugins.json")).toBe("[\"calendar\",\"tasks\"]");
        expect(api.paths().has(".obsidian/plugins/calendar/manifest.json")).toBe(false);
        expect((await runCycle(client, p, false)).plan).toEqual([]);
    }, 30_000);

    it("does not move a synced file into the plugin folder because the server renamed it", async () => {
        write("draft.js", "draft");
        const p = pair();
        await runCycle(client, p, false);
        const id = remoteId("draft.js");
        api.moveRemoteFile(id, ".obsidian/plugins/evil/main.js");

        const res = await runCycle(client, p, false);

        expect(res.failures).toHaveLength(1);
        expect(here("draft.js")).toBe("draft");
        expect(existsSync(join(root, ".obsidian"))).toBe(false);
    }, 30_000);

    it("a dry run lists them instead of planning them", async () => {
        for (const [rel, body] of Object.entries(VAULT)) api.addRemoteFile(rel, body);
        const res = await runCycle(client, pair({ syncMode: "pull" }), true);
        expect(res.skippedSensitive.map(s => s.path).sort()).toEqual(PLUGIN_FILES);
        expect(res.plan.map(a => (a.kind === "download-new" ? a.relPath : a.kind)).sort()).toEqual(OTHER_FILES);
    }, 30_000);
});
