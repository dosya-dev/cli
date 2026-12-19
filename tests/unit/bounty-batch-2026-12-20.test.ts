/**
 * Bounty reports 2026-12-19/20:
 *  - ct_moWp / ct_fFO1: a folder named `..config` inside the current folder
 *    passed the config-dir containment check (prefix test, not a segment test);
 *  - ct_59K7 / ct_OsFB / ct_nO5H / ct_jaKq / ct_AWMv / ct_eHr8: auto-loaded
 *    names missing from the sensitive-path list;
 *  - ct_bpMR: a download/sync ROOT of ~/.ssh made `authorized_keys` live.
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { configDirProblem } from "../../src/config";
import { sensitiveDownloadPathReason, sensitiveRootReason } from "../../src/sync/sensitive-path";
import { sensitiveRootLocation, sensitiveSyncPathReason } from "../../src/sync/sensitive-sync";

describe("configDirProblem: '..name' is a folder, not a step up", () => {
    const home = "/home/victim";
    for (const seg of ["..config", "...config", "..x"]) {
        it(`refuses <cwd>/${seg}/dosya`, () => {
            expect(configDirProblem(`/work/repo/${seg}/dosya`, "/work/repo", home)).not.toBeNull();
        });
    }
    it("still accepts a config dir outside the folder", () => {
        expect(configDirProblem("/home/victim/.dosya", "/work/repo", home)).toBeNull();
        expect(configDirProblem("/etc/xdg/dosya", "/work/repo", home)).toBeNull();
        expect(configDirProblem("/work/other/dosya", "/work/repo", home)).toBeNull();
    });
});

describe("sensitive-path list: names reported 2026-12-19/20", () => {
    const files = [
        ".pylintrc", "pylintrc", ".mkshrc", ".yashrc", ".yash_profile", ".wezterm.lua", ".alacritty.toml",
        "jupyter_config.py", ".ghci", ".ocamlinit", ".mbsyncrc", ".claude.json", "authorized_keys",
        "lefthook.yaml", "lefthook.toml", "lefthook.json", "lefthook-local.yaml", ".lefthook.json", "prek.toml",
        "Jenkinsfile", ".drone.yml", ".woodpecker.yml", "appveyor.yml", ".cirrus.yml", ".pre-commit-config.yml",
        ".sbtrc",
    ];
    for (const f of files) it(`refuses ${f}`, () => expect(sensitiveDownloadPathReason(`proj/${f}`)).not.toBeNull());
    const nested = [
        ".hammerspoon/init.lua", ".azure/cliextensions/x/__init__.py", ".sbt/1.0/plugins/p.sbt", ".stack/config.yaml",
        ".cabal/config", ".ghcup/bin/x", ".elan/bin/lean", ".opam/default/bin/x", ".vagrant.d/plugins.json",
        ".terraform.d/plugins/x", ".woodpecker/build.yml", ".buildkite/pipeline.yml",
    ];
    for (const p of nested) it(`refuses ${p}`, () => expect(sensitiveDownloadPathReason(p)).not.toBeNull());
    it("leaves ordinary files alone", () => {
        for (const p of ["notes/lefthook.md", "src/main.py", "README", "docs/pylint.txt"]) expect(sensitiveDownloadPathReason(p)).toBeNull();
    });
});

describe("sensitive root", () => {
    it("a root that is or is inside a sensitive folder counts", () => {
        expect(sensitiveRootReason("/home/u/.ssh")).not.toBeNull();
        expect(sensitiveRootReason("/home/u/.config/autostart")).not.toBeNull();
        expect(sensitiveRootReason("C:\\Users\\u\\.ssh")).not.toBeNull();
        expect(sensitiveRootReason("/home/u/projects/site")).toBeNull();
        expect(sensitiveRootReason("/")).toBeNull();
    });
    it("sync judges the root, also through a symlink", () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-root-")));
        try {
            const ssh = join(base, ".ssh");
            mkdirSync(ssh);
            symlinkSync(ssh, join(base, "keys"));
            expect(sensitiveSyncPathReason(ssh, "authorized_keys")).not.toBeNull();
            expect(sensitiveSyncPathReason(join(base, "keys"), "notes.txt")).not.toBeNull();
            expect(sensitiveRootLocation(join(base, "plain"))).toBeNull();
            mkdirSync(join(base, "plain"));
            expect(sensitiveSyncPathReason(join(base, "plain"), "notes.txt")).toBeNull();
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });
});
