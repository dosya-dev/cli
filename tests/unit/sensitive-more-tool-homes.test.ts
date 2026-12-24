import { describe, expect, it } from "bun:test";
import { sensitiveDownloadPathReason, sensitiveStraddleReason } from "../../src/sync/sensitive-path";

const REFUSED = [
    // Remote-editor homes: their extensions load on the next connection.
    ".vscode-server/extensions/a.b-1.0.0/extension.js", ".vscode-server-insiders/data/Machine/settings.json",
    ".vscode-insiders/extensions/a.b-1.0.0/package.json", ".vscode-oss/argv.json", ".cursor-server/extensions/x/package.json",
    ".windsurf-server/extensions/x/package.json", ".positron-server/extensions/x/package.json",
    // Scripts conda sources when an environment is switched on or off.
    "miniconda3/etc/conda/activate.d/x.sh", ".conda/envs/a/etc/conda/deactivate.d/x.sh",
    // Tool homes.
    ".gem/ruby/3.3.0/plugins/rubygems_plugin.rb", ".lein/profiles.clj", ".pki/nssdb/cert9.db",
    ".terraform/providers/registry.terraform.io/a/b/1.0.0/linux_amd64/terraform-provider-b",
    "Library/Keychains/login.keychain-db",
    // Pipelines.
    ".teamcity/settings.kts", ".builds/ci.yml", ".build.yml", ".build.yaml", ".gitpod.yml", ".gitpod.yaml",
    // Start-up files.
    "startup.m", ".guile", ".RData", ".tclshrc", ".wishrc", ".emacs.el", ".gdbearlyinit", ".rspec",
    ".pnpmfile.mjs", ".pnp.cjs", ".pnp.js", ".pnp.loader.mjs", ".msmtprc", ".mpoprc", ".offlineimaprc",
    // Access.
    ".erlang.cookie", ".vault", ".vault-token", ".dockercfg",
];

const ORDINARY = [
    "results/model.RData", "startup.md", "src/startup.mjs", "matlab/start.m", "vault/notes.md", "Keychains/list.txt",
    "gem/readme.md", "conda/environment.yml", "activate.d/readme.md", "build.yml", "terraform/main.tf", ".terraform.lock.hcl",
    "teamcity/readme.md", "project.clj", "pnp.cjs", "erlang.cookie.md",
];

describe("more places that tools load on their own", () => {
    it.each(REFUSED)("refuses %s", path => {
        expect(sensitiveDownloadPathReason(path)).not.toBeNull();
        expect(sensitiveDownloadPathReason(`work/${path}`)).not.toBeNull();
    });

    it.each(ORDINARY)("leaves %s alone", path => {
        expect(sensitiveDownloadPathReason(path)).toBeNull();
    });

    it("also when the root ends inside such a place", () => {
        expect(sensitiveStraddleReason("/Users/me/Library", "Keychains/login.keychain-db")).not.toBeNull();
        expect(sensitiveStraddleReason("/opt/miniconda3/etc/conda", "activate.d/x.sh")).not.toBeNull();
    });
});
