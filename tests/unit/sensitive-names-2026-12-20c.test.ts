/**
 * Bounty email 2026-12-20 (gufron sadudu): names that run or configure code
 * and passed the sensitive-path list in the CLI and desktop.
 */
import { describe, it, expect } from "bun:test";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";

describe("sensitive names from the 2026-12-20 email", () => {
    for (const p of [
        ".htaccess", "public/.user.ini", "php.ini", "web.config", ".htpasswd", ".iex.exs", ".erlang",
        "sub/.octaverc", ".Renviron", "etc/Rprofile.site", ".perldb", ".radare2rc", ".ackrc", ".gemrc",
        ".aider.conf.yml", ".aider.conf.yaml", "PHP.INI",
        "venv/lib/python3.12/site-packages/evil.pth", "lib/python3/dist-packages/x.py",
    ]) {
        it(`refuses ${p}`, () => expect(sensitiveDownloadPathReason(p)).not.toBeNull());
    }
    it("refuses creating a site-packages folder", () => {
        expect(sensitiveDownloadPathReason("venv/lib/site-packages", { directory: true })).not.toBeNull();
    });
    for (const p of ["models/resnet50.pth", "checkpoint.pth", "docs/php.ini.md", "config.ini", "web.config.example"]) {
        it(`leaves ${p} alone`, () => expect(sensitiveDownloadPathReason(p)).toBeNull());
    }
});
