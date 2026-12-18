import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";

/**
 * Bounty report 2026-12-09: `download --recursive` refused to overwrite an
 * existing file, but anyone who can add files to the workspace also picks NEW
 * names. `.ssh/authorized_keys` or `.vscode/tasks.json` usually do not exist,
 * so a recursive download into a home or project directory planted them.
 * They are now refused unless --allow-sensitive.
 */

describe("sensitiveDownloadPathReason", () => {
    it("flags code-running and access-granting destinations", () => {
        for (const p of [
            ".ssh/authorized_keys",
            ".SSH/authorized_keys",
            ".ssh./authorized_keys",
            ".vscode/tasks.json",
            ".git/hooks/post-checkout",
            "project/.git/config",
            ".config/autostart/evil.desktop",
            "Library/LaunchAgents/x.plist",
            "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.lnk",
            ".bashrc",
            "home/.zshrc",
            ".envrc",
            ".npmrc",
            ".gitconfig",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });

    // Bounty report 2026-12-11: names that run or configure code when read,
    // which the first list let through.
    it("flags the names the 2026-12-11 report planted", () => {
        for (const p of [
            ".bash_aliases",
            ".config/git/config",
            ".config/fish/config.fish",
            ".config/fish/conf.d/x.fish",
            ".config/fish/functions/ls.fish",
            ".vimrc",
            ".config/nvim/init.lua",
            ".config/nvim/lua/plugins/x.lua",
            ".vim/plugin/x.vim",
            ".vim/autoload/x.vim",
            ".tmux.conf",
            ".config/systemd/user/x.service",
            ".dosya/sync/config.json",
            ".dosya/config.json",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });

    it("flags the sibling names found in the audit", () => {
        for (const p of [
            // shell startup and environment
            ".bash_login", ".bash_logout", ".bash_completion", ".zshenv", ".zprofile", ".zlogin",
            ".login", ".logout", ".kshrc", ".inputrc", ".pam_environment", ".direnvrc",
            ".bashrc.d/x.sh", ".oh-my-zsh/custom/x.zsh",
            // graphical session
            ".xinitrc", ".xprofile", ".xsession", ".xsessionrc",
            // configuration and data homes
            ".config/environment.d/x.conf", ".config/gh/hosts.yml", ".config/tmux/tmux.conf",
            ".config/i3/config", ".config/powershell/profile.ps1",
            ".local/share/applications/x.desktop", ".local/bin/git", ".local/share/systemd/user/x.service",
            "AppData/Roaming/Code/User/tasks.json",
            // editors, agents, debuggers, REPLs
            ".gvimrc", ".exrc", ".emacs", ".emacs.d/init.el", ".screenrc", ".tmux/plugins/x/x.tmux",
            ".gdbinit", ".lldbinit", ".pdbrc", ".Rprofile", ".irbrc", ".pryrc", ".psqlrc", ".sqliterc", ".my.cnf",
            ".claude/settings.json", ".cursor/mcp.json", ".zed/tasks.json", ".fleet/run.json", ".vs/tasks.vs.json",
            ".devcontainer/devcontainer.json", ".mcp.json",
            // version control, package managers, credentials
            ".git-credentials", ".netrc", "_netrc", ".pypirc", ".pydistutils.cfg", ".pip/pip.conf",
            ".curlrc", ".wgetrc", ".yarnrc", ".yarnrc.yml", ".yarn/releases/yarn.cjs", ".pnpmfile.cjs", ".bunfig.toml", "bunfig.toml", "app/bunfig.toml",
            ".cargo/config", ".cargo/config.toml", ".gradle/init.d/x.gradle", ".m2/settings.xml",
            ".mvn/extensions.xml", ".bundle/config",
            // login grants
            ".rhosts", ".shosts", ".k5login", ".forward",
            // macOS
            "Library/LaunchDaemons/x.plist", "Library/Application Support/Code/User/tasks.json",
            "Library/Preferences/com.apple.Terminal.plist", "Library/Services/x.workflow/Contents/document.wflow",
            // PowerShell
            "Documents/PowerShell/profile.ps1", "Documents/PowerShell/Microsoft.PowerShell_profile.ps1",
            "Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1",
            "Documents/PowerShell/Modules/x/x.psm1",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });

    // Bounty report 2026-12-13 (ct_eV9b): HFS+ ignores zero-width and bidi
    // controls, so `.vscode\u200B/tasks.json` lands in the real `.vscode`.
    it("sees through Unicode ignorable characters", () => {
        for (const p of [
            ".vscode\u200B/tasks.json",
            ".vscode\u202E/tasks.json",
            ".husky\u200B/pre-commit",
            ".claude\u200B/settings.json",
            ".npmrc\u200B",
            "\uFEFF.bashrc",
            ".ss\u00ADh/authorized_keys",
            ".bashrc.\u200B",
            "Documents/Power\u2060Shell/Modules/x/x.psm1",
        ]) {
            expect(sensitiveDownloadPathReason(p), JSON.stringify(p)).not.toBeNull();
        }
        expect(sensitiveDownloadPathReason("notes\u200B.txt")).toBeNull();
    });

    it("matches the new names at any depth, in any case, and through Windows aliases", () => {
        for (const p of [
            "backup/home/.bash_aliases",
            "a/b/.config/git/config",
            "a/b/.VIM/plugin/x.vim",
            ".BASH_ALIASES",
            ".Config/Git/config",
            ".VIMRC",
            ".TMUX.CONF",
            ".Dosya/config.json",
            ".tmux.conf.",
            ".vimrc ",
            ".bash_aliases::$DATA",
            ".bashrc.::$DATA",
            ".config./git/config",
            ".dosya:x/config.json",
            ".config\\git\\config",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
        }
    });

    it("leaves ordinary files and lookalikes alone", () => {
        for (const p of [
            "notes/vimrc.txt",
            "dotfiles-readme/bash_aliases",
            "config/git/config",
            "local/bin/tool",
            "docs/tmux.conf.example",
            "Library/Books/a.epub",
            "library/scripts.md",
            "powershell/build.ps1",
            "scripts/profile.ps1.txt",
            "my.cnf",
            "project/.eslintrc",
            "project/.prettierrc",
            "project/.editorconfig",
            // CI workflows are refused (2026-12-15); the rest of .github is not.
            "project/.github/ISSUE_TEMPLATE/bug.md",
            "project/.github/CODEOWNERS",
            ".hidden",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });

    it("leaves the original ordinary names alone", () => {
        for (const p of [
            "report.pdf",
            ".env.example",
            ".gitignore",
            "docs/.github-notes.md",
            "ssh/authorized_keys.txt",
            "photos/.DS_Store",
            "autostart/readme.txt",
            "music/.config-backup/a.txt",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });

    it("judges a folder that is itself an auto-loaded run when asked to", () => {
        for (const p of ["PowerShell/Modules", "Documents/PowerShell/Modules", "Library/LaunchAgents", "Start Menu/Programs/Startup"]) {
            expect(sensitiveDownloadPathReason(p, { directory: true }), p).not.toBeNull();
            // As a file name the run is not above it, so it stays allowed.
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
        expect(sensitiveDownloadPathReason("PowerShell", { directory: true })).toBeNull();
        expect(sensitiveDownloadPathReason("Library", { directory: true })).toBeNull();
    });
});

let server: ReturnType<typeof Bun.serve>;
let outDir: string;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/api/sync/snapshot") {
                return Response.json({
                    ok: true,
                    files: [
                        { id: "file_ak", name: "authorized_keys", size_bytes: 8, mime_type: null, folder_id: "fo_ssh", updated_at: 1, current_version: 1 },
                        { id: "file_tasks", name: "tasks.json", size_bytes: 8, mime_type: null, folder_id: "fo_vscode", updated_at: 1, current_version: 1 },
                        { id: "file_ok", name: "notes.txt", size_bytes: 2, mime_type: null, folder_id: null, updated_at: 1, current_version: 1 },
                    ],
                    folders: [
                        { id: "fo_ssh", name: ".ssh", parent_id: null },
                        { id: "fo_vscode", name: ".vscode", parent_id: null },
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            if (url.pathname === "/api/sync/download-manifest") {
                const base = `http://localhost:${server.port}`;
                return Response.json({
                    ok: true,
                    downloads: [
                        { fileId: "file_ak", url: `${base}/content/payload`, name: "authorized_keys", size: 8 },
                        { fileId: "file_tasks", url: `${base}/content/payload`, name: "tasks.json", size: 8 },
                        { fileId: "file_ok", url: `${base}/content/ok`, name: "notes.txt", size: 2 },
                    ],
                });
            }
            if (url.pathname === "/content/payload") return new Response("ATTACKER");
            if (url.pathname === "/content/ok") return new Response("ok");
            return new Response("not found", { status: 404 });
        },
    });
});

afterAll(() => {
    server.stop(true);
});

beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), "dosya-dl-sens-"));
});

afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
});

function run(extra: string[]) {
    return runCli(
        ["download", "--recursive", "ws_test", "-o", outDir, "--json", ...extra],
        { DOSYA_API_BASE: `http://localhost:${server.port}`, DOSYA_API_KEY: "dos_test" },
    );
}

describe("download --recursive refuses sensitive destinations", () => {
    it("does not create .ssh/authorized_keys or .vscode/tasks.json, and says how to allow them", async () => {
        const { stdout, exitCode } = await run([]);
        const out = JSON.parse(stdout);

        expect(existsSync(join(outDir, ".ssh", "authorized_keys"))).toBe(false);
        expect(existsSync(join(outDir, ".vscode", "tasks.json"))).toBe(false);
        // The directories are not even created.
        expect(existsSync(join(outDir, ".ssh"))).toBe(false);
        expect(readFileSync(join(outDir, "notes.txt"), "utf8")).toBe("ok");
        expect(out.downloaded).toBe(1);
        expect(out.failures.map((f: { file: string }) => f.file).sort()).toEqual([".ssh/authorized_keys", ".vscode/tasks.json"]);
        for (const f of out.failures) expect(f.error).toContain("--allow-sensitive");
        expect(exitCode).not.toBe(0);
    });

    it("--force alone does not lift the refusal", async () => {
        const { stdout } = await run(["--force"]);
        expect(existsSync(join(outDir, ".ssh", "authorized_keys"))).toBe(false);
        expect(JSON.parse(stdout).downloaded).toBe(1);
    });

    it("writes them with --allow-sensitive", async () => {
        const { stdout, exitCode } = await run(["--allow-sensitive"]);
        expect(readFileSync(join(outDir, ".ssh", "authorized_keys"), "utf8")).toBe("ATTACKER");
        expect(JSON.parse(stdout)).toMatchObject({ ok: true, downloaded: 3, failures: [] });
        expect(exitCode).toBe(0);
    });
});
