import { describe, expect, it } from "bun:test";
import { sensitiveDownloadPathReason, sensitiveTail } from "../../src/sync/sensitive-path";

/**
 * CI, deploy, per-project environment and compiled-zsh names a collaborator
 * can plant to run code in the victim's workflow (bounty reports 2026-12-28):
 * Flox/devbox/devenv activate on entering the folder, the CI and deploy files
 * run on the next push or deploy, the Gradle wrapper runs on `./gradlew` and
 * IDE sync, KDE autostart runs at login, and zsh runs "<rc>.zwc" in place of
 * the rc file the guard already refuses.
 */
const REFUSED = [
    ".flox/env/manifest.toml",
    ".semaphore/semaphore.yml",
    ".packer.d/plugins/evil",
    "devbox.json",
    "proj/devenv.nix",
    "devenv.yaml",
    "buildspec.yml",
    "cloudbuild.yaml",
    "netlify.toml",
    "vercel.json",
    "fly.toml",
    ".replit",
    "Directory.Build.props",
    "src/Directory.Build.targets",
    "gradle/wrapper/gradle-wrapper.properties",
    "gradle/wrapper/gradle-wrapper.jar",
    ".idx/dev.nix",
    ".kde/share/autostart/evil.desktop",
    ".kde/Autostart/evil.sh",
    ".zshrc.zwc",
    "home/.zshenv.zwc",
    ".zprofile.zwc",
    ".bashrc.zwc",
];

const ORDINARY = [
    "data.zwc",
    "notes.zwc.txt",
    "gradle/wrapper/README.md",
    "gradle/notes.txt",
    "flox-notes.txt",
    "semaphore/pipeline.txt",
    ".idx/notes.md",
    "kde/share/autostart/launcher.txt",
    "my-vercel.json.bak",
];

describe("CI/deploy/environment and compiled-zsh names", () => {
    for (const p of REFUSED) {
        it(`refuses ${p}`, () => {
            expect(sensitiveDownloadPathReason(p)).not.toBeNull();
        });
    }
    for (const p of ORDINARY) {
        it(`allows ${p}`, () => {
            expect(sensitiveDownloadPathReason(p)).toBeNull();
        });
    }

    it("judges a .zwc name as its source for the move tail too", () => {
        expect(sensitiveTail("work/.zshrc.zwc")).toEqual([".zshrc.zwc"]);
        expect(sensitiveTail("work/data.zwc")).toBeNull();
    });
});
