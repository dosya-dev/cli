import { join } from "path";
import { existsSync, statSync, lstatSync, constants as fsConstants, mkdirSync, openSync, writeSync, closeSync, ftruncateSync, readFileSync, unlinkSync, renameSync } from "fs";
import { StallTimer } from "../stall";
import { formatBytes } from "@dosya-dev/shared";
import { createClient, DosyaClient } from "../client";
import { requireAuth, type DosyaConfig } from "../config";
import { ProgressBar } from "../progress";
import { getLongTimeout, onInterrupt } from "../runtime";
import { Resolver } from "../resolver";
import { SyncRemote, buildRemotePaths } from "../sync/remote";
import { resolveRealWithinRoot, unsafeLocalPathReason, openExclusiveTemp } from "../sync/safe-path";
import { pinDestination, checkPinnedDestination, downloadIntoPinned, renameWithinPinned } from "../sync/pinned-dest";
import { sensitiveDownloadPathReason } from "../sync/sensitive-path";
import { sensitiveRootLocation } from "../sync/sensitive-sync";
import { printJson, fatal, fatalError, log, debug, targetFailureOutcome, EXIT } from "../output";
import { sha256File } from "../hash";

const HELP = `Download a file from dosya.dev.

Usage: dosya download <file> [flags]
       dosya download --recursive <folder> -o ./dir/
       dosya download --zip <file...> -o out.zip

<file>/<folder> may be an id or a path (folder/name, or ws_id:folder/name).

Flags:
  --output, -o <path>       Output path (default: current directory)
  --recursive, -r           Download a whole folder tree, preserving structure
  --zip                     Download several files as one server-built zip
  --connections, -c <num>   Parallel connections (default: 8, max: 16)
  --force, -f               Overwrite an existing file without asking
      --allow-sensitive     Also write names that can run code or grant access
                            (.git/, .ssh/, .vscode/, .config/, shell, editor and
                            tool rc files, autostart folders). Refused by default,
                            for one file and for --recursive.
      --no-verify           Skip the ETag content-integrity check
  --workspace, -w <id>      Workspace for path lookups
  --key, -k <key>           API key override
  --json, -j                Output as JSON

Examples:
  dosya download file_abc123
  dosya download reports/q3.pdf --output ./downloads/
  dosya download --recursive reports -o ./reports-backup/
  dosya download --zip a.pdf b.pdf -o bundle.zip`;

export function downloadHelp(): void {
    console.log(HELP);
}

interface FileMetadataResponse {
    ok: boolean;
    file: {
        id: string;
        name: string;
        size_bytes: number;
        mime_type: string;
        current_version?: number | null;
        /** SHA-256 of the current bytes; null until the server has computed it. */
        content_hash?: string | null;
    };
}

interface SegmentState {
    index: number;
    start: number;
    end: number;
    bytesWritten: number;
    done: boolean;
}

interface DownloadState {
    fileId: string;
    totalSize: number;
    outputPath: string;
    connections: number;
    segments: SegmentState[];
    /**
     * Normalized origin ETag the segments were fetched against. A resume is
     * only safe when the object still has this ETag: matching on file id and
     * size alone let a same-size new version fill the missing ranges, and the
     * result mixed both versions. Sidecars written before this field existed
     * have none and are never resumed.
     */
    etag?: string | null;
    /** File version the segments came from, when the API reports one. */
    version?: number | null;
}

const DEFAULT_CONNECTIONS = 8;
const MAX_CONNECTIONS = 16;
const MIN_SEGMENT_SIZE = 5 * 1024 * 1024; // 5 MB
const RETRY_DELAYS = [1000, 3000, 8000];
const STATE_FLUSH_INTERVAL = 2000; // persist resume state at most every 2s

/**
 * Signals that the presigned URL died mid-transfer and must be re-fetched.
 * Exported so callers of `runSegmentedDownload` can drive that path.
 */
export class UrlExpiredError extends Error {
    constructor() { super("Presigned URL expired"); this.name = "UrlExpiredError"; }
}

/**
 * The object behind the file changed while (or between runs of) a ranged
 * download: a range came back with an ETag other than the one the download
 * started against. Never retried - retrying fetches more bytes of the wrong
 * version.
 */
export class ContentChangedError extends Error {
    constructor(expected: string, actual: string) {
        super(`File changed on the server during download (ETag ${expected} became ${actual}).`);
        this.name = "ContentChangedError";
    }
}

/**
 * Holds the ETag every range must carry. Starts from the probe's ETag; if the
 * probe had none, the first range ETag seen becomes the expectation so ranges
 * still have to agree with each other.
 */
export class EtagGuard {
    constructor(public expected: string | null) {}

    check(raw: string | null): void {
        const actual = normalizeEtag(raw);
        if (!actual) return;
        if (!this.expected) { this.expected = actual; return; }
        if (actual !== this.expected) throw new ContentChangedError(this.expected, actual);
    }
}

/**
 * Why a saved resume state must not be reused, or null when it is safe.
 *
 * Resuming is only sound when we can prove the remaining ranges come from the
 * same object the finished ranges came from. Without a recorded ETag, or
 * without a current one to compare it against, that cannot be proven, so the
 * download restarts instead.
 */
export function staleResumeReason(
    state: Pick<DownloadState, "etag" | "version">,
    currentEtag: string | null,
    currentVersion: number | null | undefined,
): string | null {
    if (!state.etag) return "the saved download state has no recorded ETag";
    if (!currentEtag) return "the server gave no ETag to compare against";
    if (state.etag !== currentEtag) return "the file changed on the server since the last attempt";
    if (state.version != null && currentVersion != null && state.version !== currentVersion) {
        return "the file has a new version since the last attempt";
    }
    return null;
}

function sidecarPath(outputPath: string): string {
    return outputPath + ".dosya-download";
}

/**
 * Where a download is written until it is complete AND verified. Only then is
 * it renamed over the destination, so a failed or corrupt transfer never
 * touches the file that was there before. Writing straight into the
 * destination left `--force` over an existing file as zeros after a failed
 * transfer, or as corrupt bytes after a failed integrity check (bug report
 * 2026-12-05, M1 and M3). The sync scanner ignores this suffix.
 */
export function partPathFor(outputPath: string): string {
    return outputPath + ".dosya-part";
}

/** A regular file at `p`, not a symlink or anything else. */
function isPlainFile(p: string): boolean {
    try {
        return lstatSync(p).isFile();
    } catch {
        return false;
    }
}

function loadState(outputPath: string): DownloadState | null {
    const p = sidecarPath(outputPath);
    // Only a regular file of ours: a symlink planted at the sidecar name is
    // never read through.
    if (!isPlainFile(p)) return null;
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    } catch {
        return null;
    }
}

/**
 * Persist resume state next to the output (bounty report 2026-12-18,
 * ct_iAQ2). The temp name used to be the predictable
 * `<output>.dosya-download.<pid>.tmp`, written with writeFileSync, which
 * follows a symlink: another local account that could add entries to the
 * download directory planted a link there and the CLI overwrote the link's
 * target (a shell startup file) as the downloading user. The temp file is
 * now created exclusively (O_EXCL refuses an existing file or link) with a
 * random name and mode 0600, then renamed over the sidecar; rename replaces
 * a link at the sidecar name rather than writing through it.
 */
export function saveState(outputPath: string, state: DownloadState): void {
    let tmp: string | null = null;
    try {
        const created = openExclusiveTemp(sidecarPath(outputPath));
        tmp = created.path;
        try {
            writeSync(created.fd, JSON.stringify(state));
        } finally {
            closeSync(created.fd);
        }
        renameSync(tmp, sidecarPath(outputPath));
    } catch (err) {
        if (tmp) { try { unlinkSync(tmp); } catch { /* nothing to clean up */ } }
        debug(`Could not persist resume state: ${(err as Error).message}`);
    }
}

function removeState(outputPath: string): void {
    try { unlinkSync(sidecarPath(outputPath)); } catch {}
}


async function getPresignedUrl(client: DosyaClient, fileId: string): Promise<string> {
    // Use redirect: "manual" to capture the presigned URL without downloading the file
    const res = await client.request<Response>(`/api/files/${encodeURIComponent(fileId)}/download`, {
        redirect: "manual",
    });

    // 302 redirect - extract Location header
    if (res.status === 302 || res.status === 301 || res.status === 307 || res.status === 308) {
        const location = res.headers.get("location");
        if (!location) throw new Error("Redirect response missing Location header");
        return location;
    }

    // If server returned an error
    if (!res.ok) {
        const err = res.data as unknown as { error?: string };
        throw new Error(err?.error ?? `Failed to get download URL: ${res.status}`);
    }

    throw new Error(`Unexpected response: ${res.status}`);
}

async function downloadSegment(
    url: string,
    seg: SegmentState,
    fd: number,
    bar: ProgressBar | null,
    state: DownloadState | null,
    outputPath: string,
    etagGuard: EtagGuard,
    cancelSignal?: AbortSignal,
): Promise<void> {
    let attempts = 0;
    let stall: StallTimer | null = null;

    try {
    while (attempts <= RETRY_DELAYS.length) {
        if (cancelSignal?.aborted) return;

        try {
            const rangeStart = seg.start + seg.bytesWritten;
            if (rangeStart > seg.end) { seg.done = true; return; }

            debug(`Seg ${seg.index}: ${attempts > 0 ? `retry ${attempts}, ` : ""}range ${rangeStart}-${seg.end}`);

            const segStart = Date.now();
            // A stall timer, not a fixed deadline: a segment on a slow link
            // keeps going as long as bytes keep arriving (../stall.ts).
            stall?.clear();
            stall = new StallTimer(undefined, cancelSignal);
            const res = await fetch(url, {
                headers: { Range: `bytes=${rangeStart}-${seg.end}` },
                signal: stall.signal,
            });

            if (res.status === 403) {
                await res.body?.cancel().catch(() => {});
                throw new UrlExpiredError();
            }

            if (res.status === 200) {
                await res.body?.cancel().catch(() => {});
                throw new Error("Server does not support Range requests");
            }

            if (res.status !== 206) {
                await res.body?.cancel().catch(() => {});
                throw new Error(`HTTP ${res.status}`);
            }

            // Every range must come from the object the download started
            // against. A new version uploaded mid-download (or between runs)
            // would otherwise be stitched into the same file.
            try {
                etagGuard.check(res.headers.get("etag"));
            } catch (err) {
                await res.body?.cancel().catch(() => {});
                throw err;
            }

            if (!res.body) throw new Error("No response body");

            const reader = res.body.getReader();
            let offset = rangeStart;
            let lastFlush = Date.now();

            while (true) {
                if (cancelSignal?.aborted) { await reader.cancel().catch(() => {}); return; }
                const { done, value } = await reader.read();
                if (done) break;
                stall.touch();
                writeSync(fd, value, 0, value.byteLength, offset);
                offset += value.byteLength;
                seg.bytesWritten += value.byteLength;
                if (bar) bar.update(value.byteLength);

                // Flush resume state as we go. Persisting only on segment
                // completion meant an interrupted download always restarted
                // from zero.
                if (state && Date.now() - lastFlush >= STATE_FLUSH_INTERVAL) {
                    lastFlush = Date.now();
                    saveState(outputPath, state);
                }
            }

            // A range that ends early leaves the rest of the segment as the
            // zeros the part file was pre-sized with, and a file of the right
            // size full of holes passes every later size check. Retried from
            // where it stopped, like any other broken transfer.
            const expectedEnd = seg.end + 1;
            if (offset !== expectedEnd) {
                throw new Error(`range ${rangeStart}-${seg.end} ended after ${offset - rangeStart} of ${expectedEnd - rangeStart} bytes`);
            }

            const elapsed = (Date.now() - segStart) / 1000;
            const segBytes = seg.bytesWritten;
            debug(`Seg ${seg.index}: ${formatBytes(segBytes)} in ${elapsed.toFixed(1)}s (${formatBytes(segBytes / elapsed)}/s)`);

            seg.done = true;
            if (state) saveState(outputPath, state);
            return;
        } catch (err) {
            if (cancelSignal?.aborted) return;
            if (err instanceof UrlExpiredError || err instanceof ContentChangedError) throw err;
            attempts++;
            if (attempts > RETRY_DELAYS.length) throw err;
            debug(`Seg ${seg.index}: retry ${attempts}/${RETRY_DELAYS.length} after: ${(err as Error).message}`);
            await Bun.sleep(RETRY_DELAYS[attempts - 1]);
        }
    }
    } finally {
        stall?.clear();
    }
}

export interface SegmentRunOptions {
    segments: SegmentState[];
    /** Transfer one segment; must honour `signal` and set `seg.done` on success. */
    runSegment: (seg: SegmentState, signal: AbortSignal) => Promise<void>;
    /** Obtain a fresh presigned URL after the current one expires. */
    refreshUrl: () => Promise<void>;
    /** Persist resume state at each checkpoint. */
    onCheckpoint: () => void;
    maxUrlRefreshes?: number;
}

/**
 * Drive all pending segments to completion, refreshing the presigned URL when
 * it expires mid-transfer.
 *
 * Extracted from `download()` so the abort/restart ordering can be tested:
 * `Promise.all` rejects on the first failure while its siblings are still
 * reading, and restarting a segment that still has a live writer lets that
 * writer call writeSync() on an fd the caller has already closed (EBADF, or a
 * write into a recycled descriptor). Every in-flight promise must settle
 * before the next round starts.
 */
export async function runSegmentedDownload(opts: SegmentRunOptions): Promise<void> {
    const maxRefreshes = opts.maxUrlRefreshes ?? 3;
    let urlRefreshAttempts = 0;
    let remaining = opts.segments.filter(s => !s.done);

    while (remaining.length > 0 && urlRefreshAttempts <= maxRefreshes) {
        const ac = new AbortController();
        const inFlight = remaining.map(seg => opts.runSegment(seg, ac.signal));

        try {
            await Promise.all(inFlight);
            remaining = opts.segments.filter(s => !s.done);
        } catch (err) {
            ac.abort();
            // Never leave a writer running against a segment we are about to
            // restart, or against an fd the caller is about to close.
            await Promise.allSettled(inFlight);
            opts.onCheckpoint();

            if (err instanceof UrlExpiredError && urlRefreshAttempts < maxRefreshes) {
                urlRefreshAttempts++;
                debug(`Presigned URL expired, refreshing (attempt ${urlRefreshAttempts}/${maxRefreshes})`);
                await opts.refreshUrl();
                remaining = opts.segments.filter(s => !s.done);
                continue;
            }
            throw err;
        }
    }

    if (opts.segments.some(s => !s.done)) {
        throw new Error("Download incomplete after URL refresh attempts");
    }
}

async function downloadSingle(
    url: string,
    outputPath: string,
    bar: ProgressBar | null,
): Promise<string | null> {
    const stall = new StallTimer();
    let res: Response;
    try {
        res = await fetch(url, { signal: stall.signal });
    } catch (err) {
        stall.clear();
        throw err;
    }
    // Presigned URLs live ~5 minutes; a slow single-connection transfer can
    // outlast one, and the caller needs to tell that apart from a real failure.
    if (res.status === 403) {
        stall.clear();
        await res.body?.cancel().catch(() => {});
        throw new UrlExpiredError();
    }
    if (!res.ok) { stall.clear(); throw new Error(`Download failed: HTTP ${res.status}`); }
    if (!res.body) { stall.clear(); throw new Error("No response body"); }

    const reader = res.body.getReader();
    // Download to a temp path so an aborted transfer never clobbers a good file.
    // Opened exclusively: a file or symlink already sitting at the temp name is
    // never truncated or written through.
    const { fd, path: tmpPath } = openExclusiveTemp(outputPath);
    let offset = 0;

    const releaseCleanup = onInterrupt(() => {
        try { closeSync(fd); } catch {}
        try { unlinkSync(tmpPath); } catch {}
    });

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            stall.touch();
            writeSync(fd, value, 0, value.byteLength, offset);
            offset += value.byteLength;
            if (bar) bar.update(value.byteLength);
        }
        closeSync(fd);
        renameSync(tmpPath, outputPath);
        return normalizeEtag(res.headers.get("etag"));
    } catch (err) {
        try { closeSync(fd); } catch {}
        try { unlinkSync(tmpPath); } catch {}
        throw err;
    } finally {
        stall.clear();
        releaseCleanup();
    }
}

/**
 * Run a single-connection download, re-presigning if the URL expires.
 *
 * There is no Range support on this path, so an expiry restarts the transfer -
 * but restarting beats failing outright, which is what a bare 403 used to do.
 */
async function downloadSingleWithRefresh(
    initialUrl: string,
    outputPath: string,
    makeBar: () => ProgressBar | null,
    refreshUrl: () => Promise<string>,
    maxRefreshes = 3,
): Promise<string | null> {
    let url = initialUrl;

    for (let attempt = 0; ; attempt++) {
        const bar = makeBar();
        try {
            const etag = await downloadSingle(url, outputPath, bar);
            if (bar) bar.finish();
            return etag;
        } catch (err) {
            bar?.clear();
            if (!(err instanceof UrlExpiredError) || attempt >= maxRefreshes) throw err;
            debug(`Presigned URL expired, refreshing (attempt ${attempt + 1}/${maxRefreshes})`);
            url = await refreshUrl();
        }
    }
}

/**
 * Determine whether the origin honours Range requests.
 *
 * A 403 here means the presigned URL expired, NOT that Range is unsupported -
 * conflating the two sent large downloads down the single-connection fallback,
 * where they immediately failed with "Download failed: HTTP 403".
 */
export async function probeRangeSupport(
    initialUrl: string,
    refreshUrl: () => Promise<string>,
    maxRefreshes = 3,
): Promise<{ supported: boolean; url: string; etag: string | null }> {
    let url = initialUrl;

    for (let attempt = 0; ; attempt++) {
        const probe = await fetch(url, {
            headers: { Range: "bytes=0-0" },
            signal: AbortSignal.timeout(10_000),
        });
        await probe.body?.cancel().catch(() => {});

        if (probe.status === 403) {
            if (attempt >= maxRefreshes) throw new UrlExpiredError();
            debug(`Range probe got 403, refreshing URL (attempt ${attempt + 1}/${maxRefreshes})`);
            url = await refreshUrl();
            continue;
        }

        return { supported: probe.status === 206, url, etag: normalizeEtag(probe.headers.get("etag")) };
    }
}

/**
 * The part size the API picks for a file of `size` bytes. Must match planParts
 * in apps/api/src/lib/upload/part-size.ts: 10 MiB, growing in whole MiB past
 * ~97.7 GiB so a file never needs more than R2's 10,000 parts.
 */
function multipartPartSize(size: number): number {
    const MiB = 1024 * 1024;
    return Math.max(10 * MiB, Math.ceil(Math.ceil(size / 10_000) / MiB) * MiB);
}

/** Strip the quotes and weak-validator prefix R2/S3 put around ETags. */
function normalizeEtag(raw: string | null): string | null {
    if (!raw) return null;
    return raw.replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
}

async function md5File(path: string): Promise<string> {
    const hasher = new Bun.CryptoHasher("md5");
    // Stream so a multi-GB file never lands in memory
    for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
    return hasher.digest("hex");
}

/**
 * Recompute the S3 composite ETag: MD5 of the concatenated part MD5s, then
 * "-<partCount>".
 */
async function compositeEtag(path: string, partSize: number, partCount: number): Promise<string> {
    const outer = new Bun.CryptoHasher("md5");
    const file = Bun.file(path);

    for (let i = 0; i < partCount; i++) {
        const slice = file.slice(i * partSize, Math.min((i + 1) * partSize, file.size));
        const partMd5 = new Bun.CryptoHasher("md5")
            .update(new Uint8Array(await slice.arrayBuffer()))
            .digest();
        outer.update(partMd5);
    }

    return `${outer.digest("hex")}-${partCount}`;
}

/**
 * Verify downloaded bytes against the origin's ETag.
 *
 * Size alone cannot catch silent corruption, which is the failure a backup tool
 * most needs to detect. R2 gives an MD5 ETag for single-part objects and a
 * composite for multipart ones; anything else is skipped rather than guessed at,
 * so this never produces a false alarm.
 */
/** The downloaded bytes do not match the origin's ETag. */
export class IntegrityError extends Error {
    constructor(message: string) { super(message); this.name = "IntegrityError"; }
}

export async function verifyIntegrity(outputPath: string, size: number, etag: string | null): Promise<boolean> {
    if (!etag) {
        debug("No ETag from origin - skipping content verification");
        return false;
    }

    if (/^[0-9a-f]{32}$/.test(etag)) {
        const actual = await md5File(outputPath);
        if (actual !== etag) {
            throw new IntegrityError(`Integrity check failed: content MD5 ${actual} does not match origin ETag ${etag}.`);
        }
        debug(`Content verified against ETag (md5 ${actual})`);
        return true;
    }

    const composite = /^([0-9a-f]{32})-(\d+)$/.exec(etag);
    if (composite) {
        const partCount = Number(composite[2]);
        // Only verify when the object's layout matches what this API produces
        const partSize = multipartPartSize(size);
        if (Math.ceil(size / partSize) !== partCount) {
            debug(`Composite ETag with an unknown part layout (${partCount} parts) - skipping verification`);
            return false;
        }
        const actual = await compositeEtag(outputPath, partSize, partCount);
        if (actual !== etag) {
            throw new IntegrityError(`Integrity check failed: computed ETag ${actual} does not match origin ETag ${etag}.`);
        }
        debug(`Content verified against composite ETag (${actual})`);
        return true;
    }

    debug(`Unrecognized ETag format (${etag}) - skipping content verification`);
    return false;
}

/** A lowercase SHA-256 hex digest, the format files.content_hash uses. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Compare a downloaded file with the server's SHA-256 of the file. Returns
 * false (nothing checked) when there is no usable hash; throws IntegrityError
 * on a mismatch.
 */
export async function verifySha256(path: string, contentHash: string | null | undefined): Promise<boolean> {
    if (typeof contentHash !== "string" || !SHA256_HEX.test(contentHash)) return false;
    const actual = await sha256File(path);
    if (actual !== contentHash) {
        throw new IntegrityError(`Integrity check failed: content SHA-256 ${actual} does not match dosya's ${contentHash}.`);
    }
    debug(`Content verified against SHA-256 ${actual}`);
    return true;
}

/**
 * Stream the object straight to stdout for shell pipelines.
 *
 * stdout is not seekable, so this is always a single ordered connection - no
 * segments, no resume, no sidecar. Progress stays on stderr so it does not
 * corrupt the piped bytes.
 */
async function downloadToStdout(
    initialUrl: string,
    refreshUrl: () => Promise<string>,
    maxRefreshes = 3,
): Promise<void> {
    let url = initialUrl;

    for (let attempt = 0; ; attempt++) {
        // Stall-based, like every other download path; a slow consumer on
        // the pipe is not a stall, so draining counts as progress too.
        const stall = new StallTimer();
        const res = await fetch(url, { signal: stall.signal }).catch((err) => { stall.clear(); throw err; });

        if (res.status === 403 && attempt < maxRefreshes) {
            stall.clear();
            await res.body?.cancel().catch(() => {});
            debug(`Presigned URL expired, refreshing (attempt ${attempt + 1}/${maxRefreshes})`);
            url = await refreshUrl();
            continue;
        }
        if (!res.ok) { stall.clear(); throw new Error(`Download failed: HTTP ${res.status}`); }
        if (!res.body) { stall.clear(); throw new Error("No response body"); }

        // Bun.write(Bun.stdout, response) never settles when stdout is a pipe
        // or redirect, so pump explicitly and respect backpressure from a slow
        // consumer (e.g. `| tar xz`).
        const reader = res.body.getReader();
        let written = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                stall.touch();
                if (!process.stdout.write(value)) {
                    await new Promise<void>(resolve => process.stdout.once("drain", resolve));
                    stall.touch();
                }
                written += value.byteLength;
            }
        } finally {
            stall.clear();
            reader.releaseLock();
        }

        debug(`stdout: wrote ${written} bytes`);
        return;
    }
}

/**
 * Refuse an output path that is a symbolic link (Strix pentest 2026-12-01,
 * F53). The parallel transfer opened it with a plain "w", which follows a
 * link at the final component: the bytes landed at the link's target, an
 * existing target was truncated first, and a dangling link skipped the
 * overwrite prompt altogether (existsSync follows it) while the CLI reported
 * the named path. A link is never what the user meant to overwrite, so name
 * it and stop.
 */
export function refuseSymlinkOutput(outputPath: string): void {
    let isLink = false;
    try {
        isLink = lstatSync(outputPath).isSymbolicLink();
    } catch {
        return; // nothing there yet
    }
    if (isLink) {
        throw new Error(`Refusing to write to ${outputPath}: it is a symbolic link. Remove it or choose another --output path.`);
    }
}

/**
 * Open the parallel transfer's output file without following a symlink at
 * its final component: refused up front (refuseSymlinkOutput), and opened
 * with O_NOFOLLOW where the platform has it, so a link planted between the
 * check and the open fails (ELOOP) instead of being written through. Fresh
 * downloads create/truncate; a resume opens the existing partial file.
 */
export function openParallelOutput(outputPath: string, resuming: boolean): number {
    refuseSymlinkOutput(outputPath);
    const flags = fsConstants.O_RDWR
        | (resuming ? 0 : fsConstants.O_CREAT | fsConstants.O_TRUNC)
        | (fsConstants.O_NOFOLLOW ?? 0);
    try {
        // Owner-only, like every other download path (bounty report
        // 2026-12-18, ct_jFGa).
        return openSync(outputPath, flags, 0o600);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ELOOP") {
            throw new Error(`Refusing to write to ${outputPath}: it is a symbolic link. Remove it or choose another --output path.`);
        }
        throw err;
    }
}

/** Ask before clobbering an existing file, unless --force or resuming. */
async function confirmOverwrite(outputPath: string, force: boolean, isJson: boolean): Promise<void> {
    if (force || !existsSync(outputPath)) return;

    if (isJson || !process.stdin.isTTY) {
        fatal(`${outputPath} already exists. Use --force to overwrite.`, EXIT.USAGE);
    }

    process.stdout.write(`${outputPath} already exists. Overwrite? [y/N] `);
    const reader = Bun.stdin.stream().getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const answer = new TextDecoder().decode(value ?? new Uint8Array()).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
        log("Cancelled.");
        process.exit(EXIT.OK);
    }
}

/** Download several files as one server-built zip stream. */
async function downloadZip(
    args: string[],
    flags: Record<string, string>,
    client: DosyaClient,
    defaultWorkspace: string | undefined,
): Promise<void> {
    if (args.length === 0) {
        fatal("Usage: dosya download --zip <file...> -o out.zip", EXIT.USAGE);
    }

    const resolved = await new Resolver(client).resolveMany(args, { workspace: flags.workspace, defaultWorkspace });
    const nonFile = resolved.find(r => r.type !== "file");
    if (nonFile) fatal(`--zip takes files only; "${nonFile.name}" is a folder.`, EXIT.USAGE);
    const fileIds = resolved.map(r => r.id);

    const res = await client.request<Response>("/api/files/download-zip", {
        method: "POST",
        body: { file_ids: fileIds },
        timeout: getLongTimeout(600_000),
    });
    if (!res.ok) {
        const e = res.data as unknown as { error?: string };
        throw new Error(e?.error ?? `Download failed: HTTP ${res.status}`);
    }
    const response = res.data as unknown as Response;
    if (!response.body) throw new Error("No response body");

    // Stream to stdout for pipelines: dosya download --zip a b -o - | tar t
    if (flags.output === "-") {
        const reader = response.body.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!process.stdout.write(value)) {
                    await new Promise<void>(resolve => process.stdout.once("drain", resolve));
                }
            }
        } finally {
            reader.releaseLock();
        }
        return;
    }

    let outputPath = flags.output || "dosya-download.zip";
    if (flags.output && existsSync(flags.output) && statSync(flags.output).isDirectory()) {
        outputPath = join(flags.output, "dosya-download.zip");
    }
    if (flags.force === undefined && existsSync(outputPath)) {
        fatal(`${outputPath} already exists. Use --force to overwrite.`, EXIT.USAGE);
    }

    // Write to a temp path so an aborted transfer never clobbers a good file.
    // Exclusive, as in downloadSingle.
    const { fd, path: tmp } = openExclusiveTemp(outputPath);
    const release = onInterrupt(() => {
        try { closeSync(fd); } catch {}
        try { unlinkSync(tmp); } catch {}
    });
    try {
        const reader = response.body.getReader();
        let total = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            writeSync(fd, value, 0, value.byteLength, total);
            total += value.byteLength;
        }
        closeSync(fd);
        renameSync(tmp, outputPath);
        if (flags.json !== undefined) {
            printJson({ ok: true, path: outputPath, size: total, files: fileIds.length });
        } else {
            log(`Saved ${fileIds.length} file(s) to ${outputPath} (${formatBytes(total)}).`);
        }
    } catch (err) {
        try { closeSync(fd); } catch {}
        try { unlinkSync(tmp); } catch {}
        throw err;
    } finally {
        release();
    }
}

/**
 * Size, then SHA-256 (when the server has one), then the origin ETag (when
 * it is a checkable MD5) of a downloaded temp file. Throws on any mismatch.
 */
async function checkDownloaded(tmp: string, size: number, contentHash: string | null | undefined, etag: string | null): Promise<void> {
    const written = statSync(tmp).size;
    if (written !== size) throw new IntegrityError(`incomplete download: expected ${size} bytes, received ${written}`);
    if (await verifySha256(tmp, contentHash)) return;
    await verifyIntegrity(tmp, size, etag);
}

/** Download a whole folder tree to disk, preserving structure. */
async function downloadRecursive(
    args: string[],
    flags: Record<string, string>,
    client: DosyaClient,
    config: DosyaConfig | null,
): Promise<void> {
    const target = args[0];
    if (!target) {
        fatal("Folder required. Usage: dosya download --recursive <folder> -o ./dir/", EXIT.USAGE);
    }
    const isJson = flags.json !== undefined;

    const folder = await new Resolver(client).resolve(target, {
        workspace: flags.workspace,
        defaultWorkspace: config?.default_workspace,
        expect: "folder",
    });

    const outDir = flags.output && flags.output !== "-" ? flags.output : ".";
    const isForce = flags.force !== undefined;
    const allowSensitive = flags["allow-sensitive"] !== undefined;
    const remote = new SyncRemote(client, folder.workspaceId);
    const verify = flags["no-verify"] === undefined;
    // With hashes: every file the server has hashed is checked by SHA-256
    // after it lands, before it replaces anything.
    const snap = await remote.snapshot(folder.id || null, { hashes: verify });
    const files = [...buildRemotePaths(snap.files, snap.folders, folder.id || null).values()];

    if (files.length === 0) {
        if (isJson) printJson({ ok: true, downloaded: 0 });
        else log("No files to download.");
        return;
    }

    // The help shows `-o ./dir/` for a folder that does not exist yet. The
    // containment check resolves the root's real path, so a missing root made
    // every file fail as "path escapes the target folder" (bug report
    // 2026-12-05, issue 8). The user named this folder; create it.
    try {
        mkdirSync(outDir, { recursive: true });
    } catch (err) {
        fatal(`Cannot create ${outDir}: ${(err as Error).message}`, EXIT.ERROR);
    }

    let downloaded = 0;
    const failures: { file: string; error: string }[] = [];
    const errors: unknown[] = [];
    const CHUNK = 500; // download-manifest caps at 500 ids per request

    for (let i = 0; i < files.length; i += CHUNK) {
        const batch = files.slice(i, i + CHUNK);
        let urls: Awaited<ReturnType<SyncRemote["downloadUrls"]>>;
        try {
            urls = await remote.downloadUrls(batch.map(f => f.id));
        } catch (err) {
            // Every file of this chunk failed for the same reason (a paused
            // service, a dead key); the summary below still reports what did
            // land, and the exit code follows the reason.
            for (const f of batch) {
                failures.push({ file: f.relPath, error: (err as Error).message });
                errors.push(err);
            }
            continue;
        }
        const byId = new Map(urls.map(u => [u.fileId, u]));
        for (const f of batch) {
            try {
                const u = byId.get(f.id);
                if (!u) throw new Error("no download url returned");
                // buildRemotePaths already quarantines a traversal relPath, but
                // the containment check belongs at the join too: this is the
                // sink, and a sink that trusts its caller is how the recursive
                // download became exploitable in the first place. See
                // sync/safe-path.ts.
                const full = resolveRealWithinRoot(outDir, f.relPath);
                if (!full) throw new Error(`refusing unsafe path from server: ${unsafeLocalPathReason(f.relPath)}`);
                // Anyone who can add a file to the workspace also picks NEW
                // names, which the no-clobber check below never sees:
                // `.ssh/authorized_keys` or `.vscode/tasks.json` usually do
                // not exist yet. Those destinations need an explicit opt-in.
                // See sync/sensitive-path.ts.
                if (!allowSensitive) {
                    // The root counts too: `--output ~/.ssh` makes a plain
                    // `authorized_keys` the live login list (ct_bpMR).
                    const why = sensitiveRootLocation(outDir) ?? sensitiveDownloadPathReason(f.relPath);
                    if (why) throw new Error(`skipped because ${why}. Use --allow-sensitive to download it.`);
                }
                // Never clobber a local file without --force, same as single-file
                // and --zip downloads. Anyone who can add a file to the workspace
                // picks its name, so a remote `.env` would otherwise silently
                // replace the one in the project being downloaded into.
                const exists = "already exists. Use --force to overwrite.";
                if (!isForce && existsSync(full)) throw new Error(exists);
                // Pin the destination folder before the fetch (see
                // sync/pinned-dest.ts): a folder swapped for a symlink while
                // the body streams fails this file instead of writing through
                // the link to somewhere outside the output folder.
                const pin = pinDestination(outDir, full);
                const stall = new StallTimer();
                let tmp: string;
                let etag: string | null;
                try {
                    const res = await fetch(u.url, { signal: stall.signal });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    etag = normalizeEtag(res.headers.get("etag"));
                    // A fresh exclusive temp file, never one that is already
                    // there, in the folder that was pinned.
                    tmp = await downloadIntoPinned(res, pin, () => stall.touch());
                } finally {
                    stall.clear();
                }
                // The same checks a single-file download makes, before the
                // temp file may replace anything: wrong or truncated bytes
                // used to be renamed over the target and counted as done.
                try {
                    await checkDownloaded(tmp, f.size, verify ? f.contentHash : undefined, verify ? etag : null);
                } catch (err) {
                    try { unlinkSync(tmp); } catch { /* already gone */ }
                    throw err;
                }
                // Re-check, on the pinned folder: the file may have appeared
                // during the fetch, or a folder on the way may have been
                // swapped for a link.
                try {
                    checkPinnedDestination(pin);
                    if (!isForce && existsSync(pin.target)) throw new Error(exists);
                    renameWithinPinned(pin, tmp);
                } catch (err) {
                    try { unlinkSync(tmp); } catch { /* already gone */ }
                    throw err;
                }
                downloaded++;
                if (!isJson && process.stderr.isTTY) process.stderr.write(`\r  ${downloaded}/${files.length} files`);
            } catch (err) {
                failures.push({ file: f.relPath, error: (err as Error).message });
                errors.push(err);
            }
        }
    }
    if (!isJson && process.stderr.isTTY) process.stderr.write("\n");

    // A paused service exits 75 and --json carries the standard failure
    // fields, as every other command does; see targetFailureOutcome.
    const outcome = failures.length > 0
        ? targetFailureOutcome(failures.map(f => ({ target: f.file, error: f.error })), errors, downloaded)
        : null;
    if (isJson) {
        printJson({ ...(outcome ? outcome.json : { ok: true }), downloaded, failures });
    } else {
        for (const fl of failures) console.error(`Failed: ${fl.file}: ${fl.error}`);
        log(`Downloaded ${downloaded} file(s) to ${outDir}/`);
    }
    if (outcome) process.exit(outcome.exitCode);
}

export async function download(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { downloadHelp(); return; }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const target = args[0];
    if (flags.zip === undefined && flags.recursive === undefined && !target) {
        fatal("File required. Usage: dosya download <file>", EXIT.USAGE);
    }

    const numConnections = Math.min(
        Math.max(1, parseInt(flags.connections || String(DEFAULT_CONNECTIONS), 10) || DEFAULT_CONNECTIONS),
        MAX_CONNECTIONS,
    );

    try {
        // --recursive: pull a whole folder tree, preserving structure.
        if (flags.recursive !== undefined) {
            return await downloadRecursive(args, flags, client, config);
        }

        // --zip: a single server-built zip of several files.
        if (flags.zip !== undefined) {
            return await downloadZip(args, flags, client, config?.default_workspace);
        }

        // Resolve the target (id or path) to a concrete file id.
        const resolved = await new Resolver(client).resolve(target, {
            workspace: flags.workspace,
            defaultWorkspace: config?.default_workspace,
        });
        if (resolved.type !== "file") {
            fatal("download targets a file. Use --zip for many files, or 'dosya tree' to browse.", EXIT.USAGE);
        }
        const fileId = resolved.id;

        // Get file metadata
        const data = await client.get<FileMetadataResponse>(`/api/files/${encodeURIComponent(fileId)}`);
        const meta = data.file;

        // `-o -` streams to stdout for pipelines: dosya download <id> -o - | tar xz
        if (flags.output === "-") {
            const toStdout = async (): Promise<string> => {
                presignedUrl = await getPresignedUrl(client, fileId);
                return presignedUrl;
            };
            let presignedUrl = await getPresignedUrl(client, fileId);
            await downloadToStdout(presignedUrl, toStdout);
            return;
        }

        // Determine output path
        const outFlag = flags.output;
        let outputPath: string;
        // meta.name is server-controlled, so landing it in a directory is the
        // same containment problem as the recursive download. An explicit
        // --output FILE is the user's own path and is used verbatim.
        const intoDir = (dir: string): string => {
            const full = resolveRealWithinRoot(dir, meta.name);
            if (!full) fatal(`Server returned an unsafe file name: ${JSON.stringify(meta.name)} (${unsafeLocalPathReason(meta.name)})`, EXIT.ERROR);
            // Same opt-in as --recursive: whoever can name a file in the
            // workspace picks this name, and a new `.envrc` or `.npmrc` never
            // trips the overwrite prompt below. An explicit `--output FILE`
            // is the user's own choice and skips this. See sync/sensitive-path.ts.
            if (flags["allow-sensitive"] === undefined) {
                const why = sensitiveRootLocation(dir) ?? sensitiveDownloadPathReason(meta.name);
                if (why) fatal(`Refusing to write ${JSON.stringify(meta.name)} because ${why}. Use --allow-sensitive, or name the file yourself with --output <file>.`, EXIT.ERROR);
            }
            return full!;
        };
        if (outFlag) {
            const outStat = existsSync(outFlag) ? statSync(outFlag) : null;
            if (outStat?.isDirectory()) {
                outputPath = intoDir(outFlag);
            } else {
                outputPath = outFlag;
            }
        } else {
            outputPath = intoDir(process.cwd());
        }

        const isJson = flags.json !== undefined;
        const isForce = flags.force !== undefined;
        const verify = flags["no-verify"] === undefined;
        let originEtag: string | null = null;
        const totalSize = meta.size_bytes;

        // Before the overwrite prompt (whose existsSync follows a link) and
        // before any sink opens the path.
        refuseSymlinkOutput(outputPath);

        // Everything is written to the part file; the destination is only
        // replaced once the download is complete and verified.
        const partPath = partPathFor(outputPath);

        // Check for existing download state (resume)
        let state = loadState(outputPath);
        let resuming = false;
        if (state && state.fileId === fileId && state.totalSize === totalSize && isPlainFile(partPath)) {
            const completedBytes = state.segments.reduce((sum, s) => sum + s.bytesWritten, 0);
            if (completedBytes > 0 && completedBytes < totalSize) {
                resuming = true;
                if (!isJson) log(`Resuming download: ${formatBytes(completedBytes)}/${formatBytes(totalSize)} already downloaded`);
            } else {
                state = null;
            }
        } else {
            state = null;
        }

        if (!resuming) {
            await confirmOverwrite(outputPath, isForce, isJson);
            // A stale sidecar from an unrelated attempt would confuse the next run
            removeState(outputPath);
        }

        if (!isJson && !resuming) log(`File: ${meta.name} (${formatBytes(totalSize)})`);

        // Get presigned URL (does NOT download the file - captures redirect)
        if (!isJson) process.stderr.write("Connecting...\r");
        let presignedUrl = await getPresignedUrl(client, fileId);
        debug(`Presigned URL obtained`);

        const refreshUrl = async (): Promise<string> => {
            presignedUrl = await getPresignedUrl(client, fileId);
            return presignedUrl;
        };
        const makeBar = () => (isJson ? null : new ProgressBar(meta.name, totalSize));

        const useParallel = totalSize >= MIN_SEGMENT_SIZE * 2 && numConnections > 1;

        if (!useParallel) {
            // Small file - single connection, no Range needed
            debug("Single connection download");
            const etag = await downloadSingleWithRefresh(presignedUrl, partPath, makeBar, refreshUrl);
            await finishDownload(partPath, outputPath, meta, isJson, 1, etag, verify, meta.content_hash);
            return;
        }

        // Parallel download path. Probe Range support - and the object's
        // current ETag - on every run, resumed or not: a resume has to prove
        // the object is still the one the finished ranges came from.
        const probe = await probeRangeSupport(presignedUrl, refreshUrl);
        presignedUrl = probe.url;
        originEtag = probe.etag;

        if (resuming && state) {
            const stale = probe.supported
                ? staleResumeReason(state, originEtag, meta.current_version)
                : "the server no longer supports ranged downloads";
            if (stale) {
                // The partial file and sidecar are ours (they matched this file
                // id and size), so restarting over them needs no prompt.
                if (!isJson) log(`Restarting download: ${stale}.`);
                debug(`Discarding resume state: ${stale}`);
                removeState(outputPath);
                state = null;
                resuming = false;
            }
        }

        if (!probe.supported) {
            debug("Server does not support Range requests, falling back to single connection");
            // The probe consumed part of the object; start from a fresh URL
            const etag = await downloadSingleWithRefresh(await refreshUrl(), partPath, makeBar, refreshUrl);
            await finishDownload(partPath, outputPath, meta, isJson, 1, etag, verify, meta.content_hash);
            return;
        }

        // Build or reuse segments
        const effectiveConns = Math.min(
            numConnections,
            Math.max(1, Math.floor(totalSize / MIN_SEGMENT_SIZE)),
        );

        if (!state) {
            const segmentSize = Math.ceil(totalSize / effectiveConns);
            const segments: SegmentState[] = [];
            for (let i = 0; i < effectiveConns; i++) {
                const start = i * segmentSize;
                const end = Math.min(start + segmentSize - 1, totalSize - 1);
                segments.push({ index: i, start, end, bytesWritten: 0, done: false });
            }
            state = {
                fileId, totalSize, outputPath, connections: effectiveConns, segments,
                etag: originEtag,
                version: meta.current_version ?? null,
            };
        }

        const activeState = state;
        const pendingSegments = activeState.segments.filter(s => !s.done);
        const alreadyDownloaded = activeState.segments.reduce((sum, s) => sum + s.bytesWritten, 0);

        debug(`Parallel download: ${pendingSegments.length} segments pending, ${activeState.segments.length} total, ${formatBytes(Math.ceil(totalSize / activeState.segments.length))}/segment`);

        const bar = isJson ? null : new ProgressBar(meta.name, totalSize);
        // Account for already downloaded bytes in progress bar
        if (bar && alreadyDownloaded > 0) bar.update(alreadyDownloaded);

        // Pre-allocate the part file. A fresh one is created exclusively, so a
        // file or symlink planted at the part name is never written through;
        // a resume reopens only a regular file (checked above).
        if (!resuming) {
            try { unlinkSync(partPath); } catch { /* none there */ }
        }
        // Owner-only (bounty report 2026-12-18, ct_jFGa): the parallel path
        // used the default 0666 & umask, so a large download was readable by
        // other local accounts while a small one (openExclusiveTemp) was not.
        // A resume never follows a link planted at the part name after the
        // isPlainFile check above.
        const fd = resuming
            ? openSync(partPath, fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0))
            : openSync(partPath, "wx", 0o600);
        if (!resuming) ftruncateSync(fd, totalSize);

        // Save initial state
        saveState(outputPath, activeState);

        // On Ctrl+C, flush progress so the next run can actually resume
        let fdOpen = true;
        const closeFd = () => {
            if (!fdOpen) return;
            fdOpen = false;
            try { closeSync(fd); } catch {}
        };
        const releaseCleanup = onInterrupt(() => {
            bar?.clear();
            saveState(outputPath, activeState);
            closeFd();
        });

        const downloadStart = Date.now();
        const etagGuard = new EtagGuard(originEtag);

        try {
            await runSegmentedDownload({
                segments: activeState.segments,
                runSegment: (seg, signal) =>
                    downloadSegment(presignedUrl, seg, fd, bar, activeState, outputPath, etagGuard, signal),
                refreshUrl: async () => { presignedUrl = await getPresignedUrl(client, fileId); },
                onCheckpoint: () => saveState(outputPath, activeState),
            });
        } catch (err) {
            if (err instanceof ContentChangedError) {
                // The file on disk now holds bytes from two versions. Neither
                // it nor the sidecar may survive: a resume would finish the
                // mix, and a script might pick up the half-written file.
                bar?.clear();
                closeFd();
                removeState(outputPath);
                try { unlinkSync(partPath); } catch {}
                throw new Error(`${err.message} Nothing was saved; re-run to download the current version.`);
            }
            throw err;
        } finally {
            releaseCleanup();
            closeFd();
        }

        // Every byte of the file must have arrived through a range; the part
        // file's own size says nothing (it was created at full size).
        const received = activeState.segments.reduce((sum, sg) => sum + sg.bytesWritten, 0);
        if (received !== totalSize) {
            bar?.clear();
            throw new Error(`Incomplete download: received ${formatBytes(received)} of ${formatBytes(totalSize)}. Re-run to resume.`);
        }

        if (bar) bar.finish();

        const elapsed = (Date.now() - downloadStart) / 1000;
        debug(`All segments complete. Total: ${formatBytes(totalSize)} in ${elapsed.toFixed(1)}s (${formatBytes(totalSize / elapsed)}/s)`);

        // When the probe gave no ETag but the ranges did (and all agreed), that
        // is the ETag to verify against.
        await finishDownload(partPath, outputPath, meta, isJson, effectiveConns, etagGuard.expected, verify, meta.content_hash);
    } catch (err) {
        fatalError(err);
    }
}

export async function finishDownload(
    partPath: string,
    outputPath: string,
    meta: { name: string; size_bytes: number },
    isJson: boolean,
    connections: number,
    etag: string | null,
    verify: boolean,
    contentHash?: string | null,
): Promise<void> {
    const written = statSync(partPath).size;
    debug(`File verified: ${written} bytes written`);

    if (written !== meta.size_bytes) {
        // A short file is a failed download, not a warning. Keep the resume
        // sidecar - telling the user to re-run only helps if the state that
        // makes resuming possible is still on disk.
        fatal(
            `Incomplete download: expected ${formatBytes(meta.size_bytes)} but wrote ${formatBytes(written)}. ` +
            `Re-run to resume.`,
        );
    }

    // `verified` is true only when the bytes were actually checked against a
    // known origin ETag. A missing or unrecognized ETag keeps the old
    // behaviour (the download still succeeds) but is never reported as
    // verified.
    let verified = false;
    if (verify) {
        try {
            // The server's SHA-256 of the file, when it has one, is the
            // strongest check there is and does not depend on the storage
            // backend's ETag format.
            if (await verifySha256(partPath, contentHash)) verified = true;
            if (await verifyIntegrity(partPath, meta.size_bytes, etag)) verified = true;
        } catch (err) {
            if (!(err instanceof IntegrityError)) throw err;
            // Corrupt bytes are never kept, and never renamed into place: the
            // file that was at the destination (if any) is left as it was.
            try { unlinkSync(partPath); } catch {}
            removeState(outputPath);
            const kept = existsSync(outputPath) ? ` ${outputPath} was left unchanged.` : "";
            fatal(`${err.message} The download was discarded.${kept}`);
        }
    } else {
        debug("Content verification disabled via --no-verify");
    }

    // Only now is the download provably complete: put it in place.
    renameSync(partPath, outputPath);
    removeState(outputPath);

    if (isJson) {
        printJson({ ok: true, file: meta.name, path: outputPath, size: written, verified });
        return;
    }

    log(`Saved to ${outputPath}`);
    if (verify && !verified) log("Content not verified: the server gave no hash or ETag we can check against.");
    const conns = connections > 1 ? ` (${connections} connections)` : "";
    log(`Done. ${formatBytes(written)} written${conns}.`);
}
