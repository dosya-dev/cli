import { describe, expect, it } from "bun:test";
import { sensitiveDownloadPathReason, sensitiveRootReason } from "../../src/sync/sensitive-path";

/**
 * Flatpak (~/.var/app/<id>/config|data) and Snap (~/snap/<app>/current|common)
 * keep a per-app home that mirrors .config and .local. The folders inside
 * carry no dot, so only the outer home's segment marks them (bounty report
 * 2026-12-27).
 */
const REFUSED = [
    // Flatpak VS Code: settings and extensions load on the next open.
    ".var/app/com.visualstudio.code/config/Code/User/settings.json",
    ".var/app/com.visualstudio.code/data/vscode/extensions/a.b-1.0.0/extension.js",
    // Flatpak Chromium: a planted extension.
    ".var/app/org.chromium.Chromium/config/chromium/Default/Extensions/x/1.0/manifest.json",
    // Snap homes: Code's settings, Chromium's extensions.
    "snap/code/common/.config/Code/User/settings.json",
    "snap/chromium/common/chromium/Default/Extensions/x/1.0/manifest.json",
    "snap/firefox/common/.mozilla/firefox/x.default/user.js",
    // Anywhere below the download root, not only at its top.
    "backup/home/.var/app/org.mozilla.firefox/data/x",
    "machines/laptop/snap/go/current/bin/go",
];

const ORDINARY = [
    // Similar names that are not those homes.
    "snapdragon/specs.pdf",
    "photos/snapshots/2026-12-01.jpg",
    "src/var/data.json",
    "var/log.txt",
    "snap.txt",
    "designs/snapcraft-logo.png",
];

describe("Flatpak .var and Snap homes", () => {
    it.each(REFUSED)("refuses %s", path => {
        expect(sensitiveDownloadPathReason(path)).not.toBeNull();
    });

    it.each(ORDINARY)("leaves %s alone", path => {
        expect(sensitiveDownloadPathReason(path)).toBeNull();
    });

    it("refuses a sync root inside such a home", () => {
        expect(sensitiveRootReason("/home/me/.var/app/com.visualstudio.code")).not.toBeNull();
        expect(sensitiveRootReason("/home/me/snap/chromium")).not.toBeNull();
    });
});
