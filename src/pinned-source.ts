import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, type BigIntStats } from "fs";
import { resolve } from "path";

/**
 * Upload sources bound to the file the sync engine checked, not to a path
 * (bounty report 2026-12-18, ct_nlNn).
 *
 * The sync executor confirmed a file was inside the sync root, then waited on
 * the network (upload/init) and opened the path again to read it. Another
 * local account that could rename a folder inside the root swapped that
 * folder for a symlink during the wait, and the CLI uploaded a private file
 * from outside the root as the syncing user.
 *
 * The executor now pins each upload source before any network call: it
 * resolves the path inside the root (no symlinked component) and records the
 * file's device and inode. Every read of a pinned path opens it (never
 * following a link at the last component), checks the opened file is that
 * same device and inode, and reads only through that descriptor. A swapped
 * folder makes the open land on a different file, which is refused; swapping
 * it back after the check changes nothing, because the bytes come from the
 * descriptor that was checked.
 *
 * Paths that were never pinned (the `upload` command, tests) read as before.
 */

export interface SourceIdentity {
    dev: bigint;
    ino: bigint;
}

/** The file at a pinned path is no longer the one the sync engine checked. */
export class SourceMovedError extends Error {
    constructor(path: string, why: string) {
        super(`refused to read ${path}: ${why}. The file was replaced, or a folder in its path was moved; nothing was uploaded from it. It is checked again on the next run.`);
        this.name = "SourceMovedError";
    }
}

/** null = refused at pin time; every read of that path fails. */
const pins = new Map<string, { identity: SourceIdentity | null; why: string }>();

export function pinSource(path: string, identity: SourceIdentity): void {
    pins.set(resolve(path), { identity, why: "" });
}

/** Make every read of `path` fail with `why` (it could not be pinned). */
export function refuseSource(path: string, why: string): void {
    pins.set(resolve(path), { identity: null, why });
}

export function unpinSource(path: string): void {
    pins.delete(resolve(path));
}

export function isPinned(path: string): boolean {
    return pins.has(resolve(path));
}

/**
 * Open a pinned path and prove it is the pinned file. Returns null when the
 * path is not pinned (the caller reads it the ordinary way).
 */
export function openPinned(path: string): { fd: number; st: BigIntStats } | null {
    const pin = pins.get(resolve(path));
    if (!pin) return null;
    if (!pin.identity) throw new SourceMovedError(path, pin.why);
    let fd: number;
    try {
        fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ELOOP") throw new SourceMovedError(path, "it is now a symbolic link");
        throw err;
    }
    let st: BigIntStats;
    try {
        st = fstatSync(fd, { bigint: true });
    } catch (err) {
        closeSync(fd);
        throw err;
    }
    if (!st.isFile() || st.dev !== pin.identity.dev || st.ino !== pin.identity.ino) {
        closeSync(fd);
        throw new SourceMovedError(path, "it is no longer the file that was found inside the sync folder");
    }
    return { fd, st };
}

/** What the upload code needs from a file: Bun.file satisfies it. */
export interface SourceBlob {
    slice(start?: number, end?: number): SourceBlob;
    arrayBuffer(): Promise<ArrayBuffer>;
    stream(): ReadableStream<Uint8Array>;
}

const STREAM_CHUNK = 1024 * 1024;

function readRange(fd: number, start: number, end: number): Uint8Array {
    const out = new Uint8Array(Math.max(0, end - start));
    let got = 0;
    while (got < out.byteLength) {
        const n = readSync(fd, out, got, out.byteLength - got, start + got);
        if (n === 0) break; // the file shrank; the caller's identity checks report it
        got += n;
    }
    return got === out.byteLength ? out : out.subarray(0, got);
}

class PinnedBlob implements SourceBlob {
    constructor(private readonly path: string, private readonly start = 0, private readonly end: number | null = null) {}

    slice(start = 0, end?: number): SourceBlob {
        const from = this.start + Math.max(0, start);
        let to = end === undefined ? this.end : this.start + Math.max(0, end);
        if (this.end !== null && to !== null) to = Math.min(to, this.end);
        return new PinnedBlob(this.path, from, to);
    }

    private bounds(size: bigint): [number, number] {
        const n = Number(size);
        const to = this.end === null ? n : Math.min(this.end, n);
        return [Math.min(this.start, to), to];
    }

    async arrayBuffer(): Promise<ArrayBuffer> {
        const opened = openPinned(this.path);
        if (!opened) return Bun.file(this.path).slice(this.start, this.end ?? undefined).arrayBuffer();
        try {
            const [from, to] = this.bounds(opened.st.size);
            const bytes = readRange(opened.fd, from, to);
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        } finally {
            closeSync(opened.fd);
        }
    }

    stream(): ReadableStream<Uint8Array> {
        let fd = -1;
        let pos = 0;
        let to = 0;
        const close = () => { if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } fd = -1; } };
        const path = this.path;
        // Opened on the first read, not in start(): Bun runs start() inside
        // the constructor, so a refusal would throw from stream() itself
        // rather than reach the reader like every other read error.
        let opened = false;
        return new ReadableStream<Uint8Array>({
            pull: (controller) => {
                try {
                    if (!opened) {
                        opened = true;
                        const o = openPinned(path);
                        if (!o) throw new SourceMovedError(path, "it is no longer pinned");
                        fd = o.fd;
                        [pos, to] = this.bounds(o.st.size);
                    }
                    if (pos >= to) { close(); controller.close(); return; }
                    const chunk = readRange(fd, pos, Math.min(pos + STREAM_CHUNK, to));
                    if (chunk.byteLength === 0) { close(); controller.close(); return; }
                    pos += chunk.byteLength;
                    controller.enqueue(chunk);
                } catch (err) {
                    close();
                    controller.error(err);
                }
            },
            cancel: () => close(),
        });
    }
}

/**
 * The file to read for an upload: bound to the pinned descriptor when the
 * sync engine pinned this path, otherwise Bun.file(path) as before.
 */
export function sourceFile(path: string): SourceBlob {
    return isPinned(path) ? new PinnedBlob(path) : Bun.file(path);
}

/** Stats of the pinned file (through its checked descriptor), or null when unpinned. */
export function pinnedStat(path: string): BigIntStats | null {
    const opened = openPinned(path);
    if (!opened) return null;
    closeSync(opened.fd);
    return opened.st;
}
