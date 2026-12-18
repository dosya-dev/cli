import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, symlinkSync, rmSync, statSync, lstatSync, closeSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { sensitiveDownloadPathReason } from "../../src/sync/sensitive-path";
import { saveState, openParallelOutput } from "../../src/commands/download";
import { pinUploadSources } from "../../src/sync/executor";
import { sourceFile, unpinSource, SourceMovedError } from "../../src/pinned-source";
import { sha256File } from "../../src/sync/hash";
import { fileIdentity } from "../../src/multipart";
import type { SyncAction } from "../../src/sync/types";

const posix = process.platform !== "win32";
let base: string;

beforeEach(() => { base = mkdtempSync(join(tmpdir(), "dosya-bounty-1218-")); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe("sensitive-path additions (ct_BWBo, ct_zw3I)", () => {
    const refused = [
        "conftest.py", "src/conftest.py", "tests/unit/conftest.py",
        "phpunit.xml", "phpunit.xml.dist", "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml",
        "sitecustomize.py", "usercustomize.py",
        ".codeium/windsurf/mcp_config.json",
        ".sbt/1.0/plugins/evil.sbt", ".sbt/1.0/global.sbt",
        ".mongoshrc.js", ".mongorc.js", ".mix/config.exs", ".sbclrc", ".chef/knife.rb",
        ".subversion/config", ".bazaar/plugins/evil.py",
    ];
    for (const p of refused) {
        it(`refuses ${p}`, () => { expect(sensitiveDownloadPathReason(p)).not.toBeNull(); });
    }
    it("still allows ordinary project files", () => {
        for (const p of ["src/main.py", "tests/test_app.py", "build.sbt", "composer.json", "README.md"]) {
            expect(sensitiveDownloadPathReason(p)).toBeNull();
        }
    });
});

describe.if(posix)("parallel download files are owner-only (ct_jFGa)", () => {
    it("openParallelOutput creates 0600", () => {
        const out = join(base, "big.bin");
        const fd = openParallelOutput(out, false);
        closeSync(fd);
        expect(statSync(out).mode & 0o777).toBe(0o600);
    });
});

describe.if(posix)("resume sidecar never writes through a planted link (ct_iAQ2)", () => {
    it("leaves the link target alone and writes a private sidecar", () => {
        const dir = join(base, "shared");
        mkdirSync(dir);
        const victim = join(base, ".zshenv");
        writeFileSync(victim, "ORIGINAL\n", { mode: 0o600 });
        const out = join(dir, "download.bin");
        // Links at the old predictable name and at the first exclusive-temp name.
        symlinkSync(victim, `${out}.dosya-download.${process.pid}.tmp`);
        symlinkSync(victim, `${out}.dosya-download.dosya-partial`);

        saveState(out, { fileId: "f", totalSize: 1, outputPath: "$(touch X)", connections: 1, segments: [], etag: null, version: null } as never);

        expect(readFileSync(victim, "utf8")).toBe("ORIGINAL\n");
        const sidecar = `${out}.dosya-download`;
        expect(lstatSync(sidecar).isFile()).toBe(true);
        expect(statSync(sidecar).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(sidecar, "utf8")).fileId).toBe("f");
        // Nothing left behind but the two planted links and the sidecar.
        expect(readdirSync(dir).sort()).toEqual([
            "download.bin.dosya-download",
            "download.bin.dosya-download.dosya-partial",
            `download.bin.dosya-download.${process.pid}.tmp`,
        ].sort());
    });
});

describe.if(posix)("sync upload sources are bound to the scanned file (ct_nlNn)", () => {
    function setup() {
        const root = join(base, "sync");
        const alias = join(root, "alias");
        const outside = join(base, "outside");
        mkdirSync(alias, { recursive: true });
        mkdirSync(outside);
        writeFileSync(join(alias, "secret.bin"), "HARMLESS_BAIT\n");
        writeFileSync(join(outside, "secret.bin"), "PRIVATE_CANARY\n", { mode: 0o600 });
        const actions: SyncAction[] = [{ kind: "upload-update", relPath: "alias/secret.bin", localPath: "alias/secret.bin", folderId: null, remoteId: "file_one" }];
        const full = join(root, "alias", "secret.bin");
        const swap = () => { renameSync(alias, join(root, "alias.saved")); symlinkSync(outside, alias); };
        return { root, actions, full, swap };
    }

    it("reads the scanned file normally when nothing moved", async () => {
        const { root, actions, full } = setup();
        const pinned = pinUploadSources(root, actions);
        try {
            expect(new TextDecoder().decode(await sourceFile(full).arrayBuffer())).toBe("HARMLESS_BAIT\n");
            expect(new TextDecoder().decode(await sourceFile(full).slice(2, 6).arrayBuffer())).toBe("RMLE");
            expect(await sha256File(full)).toBe(createHash("sha256").update("HARMLESS_BAIT\n").digest("hex"));
            let streamed = "";
            for await (const c of sourceFile(full).slice(1).stream()) streamed += new TextDecoder().decode(c);
            expect(streamed).toBe("ARMLESS_BAIT\n");
            expect(fileIdentity(full).size).toBe(14);
        } finally {
            for (const p of pinned) unpinSource(p);
        }
    });

    it("refuses to read after a folder in the path is swapped for a link", async () => {
        const { root, actions, full, swap } = setup();
        const pinned = pinUploadSources(root, actions);
        try {
            swap(); // what the peer did during the upload/init network wait
            await expect(sourceFile(full).arrayBuffer()).rejects.toBeInstanceOf(SourceMovedError);
            await expect(sha256File(full)).rejects.toBeInstanceOf(SourceMovedError);
            expect(() => fileIdentity(full)).toThrow(SourceMovedError);
            const reader = sourceFile(full).stream().getReader();
            await expect(reader.read()).rejects.toBeInstanceOf(SourceMovedError);
        } finally {
            for (const p of pinned) unpinSource(p);
        }
    });

    it("refuses a source whose path already ran through a link at pin time", async () => {
        const { root, actions, full, swap } = setup();
        swap();
        const pinned = pinUploadSources(root, actions);
        try {
            await expect(sourceFile(full).arrayBuffer()).rejects.toBeInstanceOf(SourceMovedError);
        } finally {
            for (const p of pinned) unpinSource(p);
        }
    });

    it("unpinned paths read as before", async () => {
        const { full } = setup();
        expect(new TextDecoder().decode(await sourceFile(full).arrayBuffer())).toBe("HARMLESS_BAIT\n");
    });
});
