import { describe, it, expect } from "bun:test";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";

/**
 * Bounty reports 2026-12-15: more files that run code when a tool reads them,
 * which `download --recursive` and sync wrote from the server. The first list
 * was claimed as desktop-only drift; it was already covered on both sides and
 * stays here as a regression.
 */
const ALREADY_COVERED = [
    ".opencode/plugin/x.ts", "opencode.json", ".codex/hooks.json", ".gemini/settings.json",
    ".windsurf/rules/x.md", ".hg/hgrc", ".hgrc", ".nvim.lua",
    ".ipython/profile_default/startup/00.py", ".julia/config/startup.jl", ".xonshrc",
];

const NEWLY_REFUSED = [
    ".jupyter/jupyter_notebook_config.py", "jupyter_notebook_config.py", "jupyter_server_config.py",
    "project/jupyter_lab_config.py",
    ".vnc/xstartup", ".procmailrc", ".mailcap", ".fetchmailrc", ".muttrc", ".gnuplot",
    ".mozilla/firefox/abc.default/user.js", ".thunderbird/abc.default/user.js",
    ".atom/init.coffee", ".doom.d/config.el", ".spacemacs", ".spacemacs.d/init.el",
    ".githooks/pre-commit", ".lefthook.yml", "lefthook.yml", "lefthook-local.yml", ".lefthook/pre-commit/x.sh",
    ".pre-commit-config.yaml",
    ".continue/config.json", ".continue/mcpServers/x.yaml", ".roo/mcp.json", ".kiro/settings/mcp.json",
    ".amazonq/mcp.json",
    "dosya.code-workspace", "project/App.Code-Workspace",
    ".terraformrc", "terraform.rc",
    // Bounty reports 2026-12-15/16: sibling auto-load locations.
    ".devcontainer.json", "project/.devcontainer.json", ".dir-locals.el", "src/.dir-locals-2.el",
    ".jj/repo/config.toml", ".sl/config", "NuGet.Config", "rust-toolchain", "rust-toolchain.toml",
    ".terraform.d/plugins/x", ".azure/config", ".oci/config",
    ".env", "app/.env", ".env.local", ".env.production", ".env.development.local",
    ".github/workflows/ci.yml", "project/.github/workflows/release.yaml", ".github/actions/setup/action.yml",
    ".gitea/workflows/ci.yml", ".forgejo/workflows/ci.yml",
    ".gitlab-ci.yml", ".circleci/config.yml", ".circleci/x.sh", ".travis.yml", "bitbucket-pipelines.yml",
    "azure-pipelines.yml",
    ".nvm/nvm.sh", ".nvm/versions/node/v22/bin/node", ".sdkman/bin/sdkman-init.sh", ".asdf/asdf.sh",
    ".rvm/scripts/rvm", ".pyenv/shims/python", ".rbenv/shims/ruby", ".nodenv/shims/node",
    ".volta/bin/node", ".rustup/settings.toml", ".bun/bin/bun", ".deno/bin/deno",
    "ansible.cfg", ".ansible.cfg", ".ansible/plugins/callback/x.py",
];

describe("2026-12-15 auto-run names", () => {
    it("still refuses the names claimed as desktop-only drift", () => {
        for (const p of ALREADY_COVERED) expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
    });

    it("refuses the newly listed names, in any case and through Windows aliases", () => {
        for (const p of NEWLY_REFUSED) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
            expect(sensitiveDownloadPathReason(p.toUpperCase()), p.toUpperCase()).not.toBeNull();
            expect(sensitiveDownloadPathReason(`${p}.`), `${p}.`).not.toBeNull();
            expect(sensitiveDownloadPathReason(`x/${p}​`), `x/${p}+ZWSP`).not.toBeNull();
        }
        // Unicode folding: the long s folds to s.
        expect(sensitiveDownloadPathReason(".ſdkman/bin/sdkman-init.sh")).not.toBeNull();
    });

    it("refuses the new folders as folders being created", () => {
        for (const p of [".github/workflows", ".circleci", ".nvm", ".continue", ".githooks", ".jupyter"]) {
            expect(sensitiveDownloadPathReason(p, { directory: true }), p).not.toBeNull();
        }
    });

    it("leaves ordinary files and lookalikes alone", () => {
        for (const p of [
            "notes.txt", "src/index.ts", "workflows.md", "workflows/ci.yml", "github/workflows/ci.yml",
            ".github/ISSUE_TEMPLATE/bug.md", ".github/CODEOWNERS", ".github/dependabot.yml",
            "package.json", "docs/ansible.cfg.example", "terraform/main.tf", "nvm/readme.md",
            "code-workspace.md", "notes/gitlab-ci.yml.txt", ".tool-versions", ".nvmrc",
            ".env.example", ".env.sample", ".env.template", "src/env.ts", "docs/.envy", "devcontainer.json.md",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
        expect(sensitiveDownloadPathReason(".github", { directory: true })).toBeNull();
    });
});

/**
 * Bounty report 2026-12-16 (ct_8VtS): JVM build launchers and editors that
 * read a per-workspace file on every run, plus every `.env.<suffix>`
 * spelling (ct_2Psm asked for `.env`; dotenv-flow, dotenvx and Compose load
 * .env.prod, .env.vault and .env.ci too).
 */
describe("2026-12-16 build-launcher and editor names", () => {
    const refused = [
        ".bazelrc", "project/.bazelrc", ".bsp/sbt.json", ".bsp/metals.json", ".helix/languages.toml",
        ".helix/config.toml", ".sbtopts", ".sbtrc", ".jvmopts", ".mill-jvm-opts",
        ".jj/repo/config.toml", ".dir-locals.el",
        ".env.prod", ".env.vault", ".env.ci", ".env.development.local", "api/.env.dev",
    ];
    it("refuses them, in any case and through Windows aliases", () => {
        for (const p of refused) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
            expect(sensitiveDownloadPathReason(p.toUpperCase()), p.toUpperCase()).not.toBeNull();
            expect(sensitiveDownloadPathReason(`${p}.`), `${p}.`).not.toBeNull();
            expect(sensitiveDownloadPathReason(`x/${p}\u200B`), `${p}+ZWSP`).not.toBeNull();
        }
        for (const p of [".bsp", ".helix", "a/.bsp"]) {
            expect(sensitiveDownloadPathReason(p, { directory: true }), p).not.toBeNull();
        }
    });
    it("leaves lookalikes and templates alone", () => {
        for (const p of [
            "notes.txt", "README.md", "bazelrc.md", "docs/bazelrc", "bsp/notes.txt", "helix/readme.md",
            "src/.env.example", ".env.sample", ".env.template", ".env.dist", "env.jvmopts", "jvmopts.txt",
            "sbtopts", "WORKSPACE", "BUILD.bazel", "build.sbt",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });
});

describe("chat, mail, download and game programs that run what they find", () => {
    const refused = [
        ".irssi/scripts/autorun/x.pl", ".weechat/python/autoload/x.py", ".mutt/muttrc", ".neomutt/neomuttrc", ".neomuttrc",
        ".newsboat/config", ".mailfilters/list", ".mailfilter", ".lftp/rc", ".lftprc", ".aria2/aria2.conf", ".rtorrent.rc",
        ".minecraft/mods/x.jar",
    ];
    it("refuses them, in any case and through Windows aliases", () => {
        for (const p of refused) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
            expect(sensitiveDownloadPathReason(p.toUpperCase()), p.toUpperCase()).not.toBeNull();
            expect(sensitiveDownloadPathReason(`${p}.`), `${p}.`).not.toBeNull();
        }
    });
    it("leaves worlds, lookalikes and notes about them alone", () => {
        for (const p of [
            ".minecraft/saves/World/level.dat", ".minecraft/resourcepacks/x.zip", "minecraft/screenshots/a.png", "minecraft/mods/x.jar",
            "irssi/notes.txt", "lftp.md", "aria2/readme.md", "rtorrent.rc.txt", "mutt/readme.md",
        ]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });
});

describe("wallets, version managers and package tools", () => {
    const refused = [
        ".bitcoin/wallet.dat", ".litecoin/litecoin.conf", ".dogecoin/dogecoin.conf", ".dashcore/dash.conf", ".luarocks/config-5.4.lua",
        ".cpan/CPAN/MyConfig.pm", ".cpanm/work/x", ".pub-cache/bin/x", ".positron/extensions/x/main.js", ".goenv/shims/go",
        ".jenv/shims/java", ".plenv/shims/perl", ".perlbrew/bin/perlbrew", ".phpenv/shims/php", ".phpbrew/bashrc", ".proto/shims/node",
    ];
    it("refuses them, in any case and through Windows aliases", () => {
        for (const p of refused) {
            expect(sensitiveDownloadPathReason(p), p).not.toBeNull();
            expect(sensitiveDownloadPathReason(p.toUpperCase()), p.toUpperCase()).not.toBeNull();
            expect(sensitiveDownloadPathReason(p.replace("/", "./")), p).not.toBeNull();
        }
    });
    it("leaves folders and files that only look like them alone", () => {
        for (const p of ["bitcoin/whitepaper.pdf", "proto/user.proto", "api.proto", "positron/notes.txt", "luarocks/readme.md", "cpan.txt"]) {
            expect(sensitiveDownloadPathReason(p), p).toBeNull();
        }
    });
});
