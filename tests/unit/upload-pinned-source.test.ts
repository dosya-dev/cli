import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, symlinkSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { walkDir, pinUploadPaths, pinExplicitPath } from "../../src/commands/upload";
import { uploadBatch, type BatchFile } from "../../src/batch-upload";
import { sourceFile, unpinSource, SourceMovedError } from "../../src/pinned-source";
import type { DosyaClient } from "../../src/client";

/**
 * `dosya upload` sources are bound to the files the walk found, not to their
 * paths (bounty report 2026-12-27). The sync engine got this rule first; the
 * upload command read by path, so between its walk and its batches a local
 * peer could swap a folder for a symbolic link and the CLI uploaded a file
 * from OUTSIDE the chosen tree as this user.
 */

const posix = process.platform !== "win32";
let base: string;

beforeEach(() => { base = mkdtempSync(join(tmpdir(), "dosya-upload-pin-")); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

function setup() {
    const root = join(base, "tree");
    const sub = join(root, "sub");
    const outside = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(sub, "innocent.txt"), "INSIDE_THE_TREE\n");
    writeFileSync(join(outside, "innocent.txt"), "SECRET-OUTSIDE-ROOT-MARKER\n", { mode: 0o600 });
    const full = join(sub, "innocent.txt");
    const swap = () => { renameSync(sub, join(root, "sub.saved")); symlinkSync(outside, sub); };
    return { root, full, swap };
}

/** A client whose only job is to capture what the batch door would receive. */
function captureClient(captured: { body: string }): DosyaClient {
    return {
        async request(_path: string, opts: { rawBody: ReadableStream<Uint8Array> }) {
            let text = "";
            for await (const chunk of opts.rawBody) text += new TextDecoder().decode(chunk);
            captured.body = text;
            return { ok: true, status: 200, data: { ok: true, results: [{ field: "f0", ok: true, fileId: "file_1", version: 1 }] } };
        },
    } as unknown as DosyaClient;
}

describe.if(posix)("upload sources are bound to the walked file", () => {
    it("uploads the inside file when nothing moved", async () => {
        const { root, full } = setup();
        const walked = walkDir(root);
        expect(walked.files).toEqual([full]);
        expect(pinUploadPaths(root, walked.files)).toEqual([]);
        try {
            const captured = { body: "" };
            const files: BatchFile[] = [{ path: full, name: "innocent.txt", folderId: null, size: 16 }];
            const outcomes = await uploadBatch(captureClient(captured), "ws_1", files, null, 60_000);
            expect(outcomes[0]!.ok).toBe(true);
            expect(captured.body).toContain("INSIDE_THE_TREE");
            expect(captured.body).not.toContain("SECRET-OUTSIDE-ROOT-MARKER");
        } finally {
            unpinSource(full);
        }
    });

    it("never uploads through a folder swapped for a link after the walk", async () => {
        const { root, full, swap } = setup();
        const walked = walkDir(root);
        expect(pinUploadPaths(root, walked.files)).toEqual([]);
        try {
            swap(); // what the peer does during the upload-limits network wait
            const captured = { body: "" };
            const files: BatchFile[] = [{ path: full, name: "innocent.txt", folderId: null, size: 27 }];
            const outcomes = await uploadBatch(captureClient(captured), "ws_1", files, null, 60_000);
            expect(outcomes[0]!.ok).toBe(false);
            expect(captured.body).not.toContain("SECRET-OUTSIDE-ROOT-MARKER");
            await expect(sourceFile(full).arrayBuffer()).rejects.toBeInstanceOf(SourceMovedError);
        } finally {
            unpinSource(full);
        }
    });

    it("refuses at pin time a path that already runs through a link", () => {
        const { root, full, swap } = setup();
        const walked = walkDir(root);
        swap();
        const refused = pinUploadPaths(root, walked.files);
        expect(refused).toHaveLength(1);
        expect(refused[0]!.path).toBe(full);
        unpinSource(full);
    });

    it("pins a single-file argument, and leaves a symlink argument the user's own pointer", async () => {
        const { full } = setup();
        expect(pinExplicitPath(full)).toBeNull();
        try {
            expect(new TextDecoder().decode(await sourceFile(full).arrayBuffer())).toBe("INSIDE_THE_TREE\n");
        } finally {
            unpinSource(full);
        }

        const link = join(base, "pointer.txt");
        symlinkSync(full, link);
        expect(pinExplicitPath(link)).toBeNull();
        // Not pinned: a symlink the user named reads as before.
        expect(new TextDecoder().decode(await sourceFile(link).arrayBuffer())).toBe("INSIDE_THE_TREE\n");
    });
});
