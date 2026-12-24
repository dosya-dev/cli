/**
 * `dosya verify`: prove a local folder is safely on dosya.
 *
 * Every local file is compared with the server's copy at the same path by
 * size and SHA-256 (the server stores the hash of each file's current
 * bytes). Nothing is uploaded, downloaded or changed on either side.
 */
import { resolve as resolvePath, join } from "path";
import { statSync } from "fs";
import { createClient } from "../client";
import { requireAuth } from "../config";
import { printJson, fatal, fatalError, log, progress, progressEnd, EXIT } from "../output";
import { sha256File } from "../hash";
import { existingFolder, Resolver } from "../resolver";
import { loadSyncConfig, pairExcludes, pairsForAdvice } from "../sync/config";
import { scanLocal, type ScanResult, type SkippedPath } from "../sync/scan";
import { SyncRemote, buildRemotePaths } from "../sync/remote";
import { lockedPaths } from "../sync/locked-folders";
import { compareFile, compareTrees, indexRemote, pathKey, type CompareResult, type LocalFile } from "../compare";
import type { RemoteFile } from "../sync/types";

const HELP = `Check that a local folder is safely on dosya.dev.

Usage:
  dosya verify <local-dir> <ws_id:remote/path> [flags]
  dosya verify --pair <pair-id> [flags]

Each local file is compared with the file at the same path on dosya, by size
and SHA-256. Nothing is uploaded, downloaded or changed.

Flags:
  --pair <id>         Verify a sync pair (its folders and excludes)
  --size-only         Compare sizes only (fast, no hashing); a size match
                      then counts as a match
  --size-only-ok      Accept files dosya has not hashed yet when their size
                      matches (exit 0 instead of 6). Not proof: a different
                      file of the same size passes
  --strict            Also fail on files that exist only on dosya, and on
                      symlinks and special files, which are never followed
  --hash-wait <secs>  When dosya is still hashing files that just landed,
                      wait up to this long for it before reporting
                      (default 120, 0 = do not wait)
  --parallel, -c <n>  Files hashed at once (default 4, max 16)
  --json, -j          Output as JSON

Results:
  identical      same size and SHA-256
  still hashing  same size; dosya is still hashing this file (it landed
                 recently). Run verify again in a few minutes
  size only      same size; dosya has no hash for this file
  different      size or SHA-256 differs
  missing        not on dosya at this path
  only on dosya  on dosya but not in the local folder (fine for push-safe)
  not checked    could not be read, over 100 GB, nested too deep, a symlink
                 or special file, or (for a pair added with
                 --one-file-system) on another filesystem. Each is listed
                 with its reason
  ignored        left out by an ignore rule: .git, .DS_Store, Thumbs.db,
                 unfinished transfers, a pair's excludes (with --pair, on
                 both sides), and a .dosyaignore in the folder

Exit codes:
  0 every local file is identical (symlinks, special files and ignored
    names are listed, not checked)
  6 files are missing, different, or only matched by size (dosya has no
    hash for them, or is still hashing them after --hash-wait), or could
    not be checked (with --strict: also files only on dosya, symlinks and
    special files)
  1 the check could not run (for example, an incomplete listing)

Before you delete the local folder, look at what is listed as not checked or
ignored: verify does not know whether that is on dosya.

Note: 'dosya upload -r ./photos' puts the files in a folder named "photos".
Point verify at that folder: dosya verify ./photos ws_abc123:photos

Examples:
  dosya verify ~/Pictures ws_abc123:Backups/Pictures
  dosya verify --pair a1b2c3d4 --json
  dosya verify ./archive ws_abc123:archive --size-only`;

export function verifyHelp(): void {
    console.log(HELP);
}

/** How many problem files the text output lists per group before "...and N more". */
const LIST_LIMIT = 50;

export interface VerifySummary {
    identical: number;
    /** Every same-size file without a server hash, still hashing or not. */
    size_only: number;
    /** The part of size_only that dosya is still hashing. */
    hash_pending: number;
    different: number;
    missing: number;
    only_on_dosya: number;
}

export function summarize(results: CompareResult[], extra: unknown[]): VerifySummary {
    const s: VerifySummary = { identical: 0, size_only: 0, hash_pending: 0, different: 0, missing: 0, only_on_dosya: extra.length };
    for (const r of results) {
        if (r.verdict === "match") s.identical++;
        else if (r.verdict === "size-match") { s.size_only++; if (r.hashPending) s.hash_pending++; }
        else if (r.verdict === "different") s.different++;
        else s.missing++;
    }
    return s;
}

/**
 * 0 when the backup is proven complete, 6 when it is not.
 *
 * A size-only match is not proof: dosya hashes a large file some time after
 * it lands, and until then a different file of the same size looks the
 * same. Counting it as success let a check pass while the server held other
 * content, so it fails unless the caller accepts size matches
 * (`--size-only-ok`, or `--size-only`, which compares nothing else).
 */
export function verifyExitCode(s: VerifySummary, strict: boolean, acceptSizeOnly = false): number {
    if (s.missing > 0 || s.different > 0) return EXIT.PARTIAL;
    if (!acceptSizeOnly && s.size_only > 0) return EXIT.PARTIAL;
    if (strict && s.only_on_dosya > 0) return EXIT.PARTIAL;
    return EXIT.OK;
}

/** A local path verify did not compare with dosya, and why. */
export interface UncheckedPath {
    path: string;
    reason: SkippedPath["reason"] | "unreadable" | "locked" | "unsafe-name";
}

const REASON_TEXT: Record<UncheckedPath["reason"], string> = {
    "unreadable": "could not be read",
    "too-deep": "folder nested too deep",
    "too-large": "file over 100 GB",
    "other-filesystem": "on another filesystem",
    "in-icloud": "only in iCloud, open it to put it on this disk",
    "not-regular": "symlink or special file, not followed",
    "locked": "locked on dosya",
    "unsafe-name": "its name cannot be saved on a disk",
};

/**
 * Everything the scan left out, split by what it means for the backup.
 * `unproven` may hold files dosya does not have, so it fails the check.
 * `harmless` never held content of its own (a link, a socket), or is on a
 * disk the pair was told to leave alone. A reason that is new to the scan
 * counts as unproven.
 */
export function uncheckedPaths(
    scan: Pick<ScanResult, "skipped" | "unreadable">,
    opts: { strict: boolean; oneFileSystem?: boolean },
): { unproven: UncheckedPath[]; harmless: UncheckedPath[] } {
    const all: UncheckedPath[] = [
        // "" is the verified folder itself.
        ...scan.unreadable.map(path => ({ path: path || ".", reason: "unreadable" as const })),
        ...scan.skipped,
    ];
    const isHarmless = (u: UncheckedPath) =>
        (u.reason === "not-regular" && !opts.strict) || (u.reason === "other-filesystem" && opts.oneFileSystem === true);
    return { unproven: all.filter(u => !isHarmless(u)), harmless: all.filter(isHarmless) };
}

/** The names behind a list of ignored paths, for one line of text. */
function ignoredNames(paths: string[]): string {
    const names = [...new Set(paths.map(p => p.split("/").pop()!))];
    return names.slice(0, 5).join(", ") + (names.length > 5 ? ", ..." : "");
}

/** Default for --hash-wait, in seconds. */
export const DEFAULT_HASH_WAIT_SECONDS = 120;
const MAX_HASH_WAIT_SECONDS = 3600;

/** Pauses between listings while dosya is still hashing; the last one repeats. */
export const HASH_WAIT_STEPS_MS = [5_000, 10_000, 15_000, 20_000, 30_000];

export function parseHashWait(raw: string | undefined): number {
    if (raw === undefined) return DEFAULT_HASH_WAIT_SECONDS;
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isInteger(n) || n < 0) {
        fatal(`Invalid --hash-wait: ${raw}. Use a whole number of seconds (0 = do not wait).`, EXIT.USAGE);
    }
    return Math.min(MAX_HASH_WAIT_SECONDS, n);
}

/**
 * A file that landed moments ago has no server hash yet; dosya computes it
 * seconds to a couple of minutes later. Instead of reporting such a file as
 * unproven straight after an upload, list again with growing pauses until
 * dosya has hashed every one of them or `budgetMs` of waiting is used up.
 * Only the files still pending are compared again. Results that are not
 * pending are returned untouched.
 */
export async function settlePendingHashes(
    results: CompareResult[],
    locals: Map<string, LocalFile>,
    opts: {
        budgetMs: number;
        relist: () => Promise<Map<string, RemoteFile>>;
        sleep?: (ms: number) => Promise<void>;
        hashFn?: (p: string) => Promise<string>;
        onWait?: (pending: number, waitedMs: number) => void;
    },
): Promise<{ results: CompareResult[]; waitedMs: number }> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    let current = results;
    let waitedMs = 0;
    let step = 0;
    for (;;) {
        const pending = current.filter(r => r.verdict === "size-match" && r.hashPending);
        if (pending.length === 0 || waitedMs >= opts.budgetMs) break;
        const delay = Math.min(HASH_WAIT_STEPS_MS[Math.min(step, HASH_WAIT_STEPS_MS.length - 1)], opts.budgetMs - waitedMs);
        step++;
        opts.onWait?.(pending.length, waitedMs);
        await sleep(delay);
        waitedMs += delay;
        const remote = await opts.relist();
        const again = new Map<string, CompareResult>();
        for (const r of pending) {
            const local = locals.get(pathKey(r.relPath));
            if (!local) continue;
            again.set(r.relPath, await compareFile(local, remote.get(pathKey(r.relPath)), { hashFn: opts.hashFn }));
        }
        current = current.map(r => again.get(r.relPath) ?? r);
    }
    return { results: current, waitedMs };
}

function parseConcurrency(raw: string | undefined): number {
    if (raw === undefined) return 4;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) fatal(`Invalid --parallel: ${raw}. Use a whole number from 1 to 16.`, EXIT.USAGE);
    return Math.min(16, n);
}

export async function verify(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { verifyHelp(); return; }

    const isJson = flags.json !== undefined;
    const strict = flags.strict !== undefined;
    const sizeOnly = flags["size-only"] !== undefined;
    const acceptSizeOnly = sizeOnly || flags["size-only-ok"] !== undefined;
    const concurrency = parseConcurrency(flags.parallel ?? flags.connections);
    const hashWaitSeconds = parseHashWait(flags["hash-wait"]);

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const resolver = new Resolver(client);

    let localRoot: string;
    let workspaceId: string;
    let remoteFolderId: string | null;
    let excludes: string[] = [];
    let oneFileSystem: boolean | undefined;
    let label: string;

    try {
        if (flags.pair !== undefined) {
            const pair = loadSyncConfig().pairs.find(p => p.id === flags.pair);
            if (!pair) fatal(`No such pair: ${flags.pair}. See: dosya sync list`, EXIT.USAGE);
            localRoot = pair.local;
            workspaceId = pair.remoteWorkspaceId;
            remoteFolderId = pair.remoteFolderId;
            excludes = pair.excludes;
            oneFileSystem = pair.oneFileSystem;
            label = `pair ${pair.id}`;
        } else {
            const [localArg, remoteRef] = args;
            if (!localArg || !remoteRef) {
                fatal("Usage: dosya verify <local-dir> <ws_id:remote/path>  (or --pair <id>)", EXIT.USAGE);
            }
            localRoot = resolvePath(localArg);
            const resolved = await existingFolder(client, await resolver.resolve(remoteRef, {
                workspace: flags.workspace,
                defaultWorkspace: config?.default_workspace,
                expect: "folder",
            }));
            workspaceId = resolved.workspaceId;
            remoteFolderId = resolved.id || null;
            label = remoteRef;
        }

        const st = statSync(localRoot, { throwIfNoEntry: false });
        if (!st || !st.isDirectory()) fatal(`Not a directory: ${localRoot}`, EXIT.USAGE);

        progress("Reading the local folder...");
        const isExcluded = pairExcludes({ local: localRoot, excludes });
        const ignored: string[] = [];
        const scan = await scanLocal(localRoot, (relPath, isFolder) => {
            const hit = isExcluded(relPath, isFolder);
            if (hit) ignored.push(relPath);
            return hit;
        }, { oneFileSystem });
        const locals: LocalFile[] = [];
        for (const [relPath, e] of scan.entries) {
            if (!e.isDir) locals.push({ relPath, absPath: join(localRoot, relPath), size: e.size });
        }

        const syncRemote = new SyncRemote(client, workspaceId);
        /** What the listing cannot show: locked folders, and names no path can be made of. */
        const unseen = new Map<string, UncheckedPath>();
        const listRemote = async () => {
            const snap = await syncRemote.snapshot(remoteFolderId, { hashes: !sizeOnly });
            if (snap.truncated) {
                progressEnd();
                fatal("dosya returned an incomplete listing, so the result would not be reliable. Try again in a minute.", EXIT.ERROR);
            }
            for (const path of await lockedPaths(resolver, workspaceId, snap.withheld, remoteFolderId)) {
                if (path === "") {
                    progressEnd();
                    fatal("This folder is locked on dosya, so nothing in it can be checked. Remove the lock, then run verify again.", EXIT.ERROR);
                }
                if (!isExcluded(path, true)) unseen.set(pathKey(path), { path, reason: "locked" });
            }
            return indexRemote(buildRemotePaths(snap.files, snap.folders, remoteFolderId, path => unseen.set(pathKey(path), { path, reason: "unsafe-name" })).values());
        };
        progress("Reading the listing from dosya...");
        const remote = await listRemote();

        // One file that cannot be opened must not end the check of all the
        // others, and must not pass as checked either.
        const unopened = new Set<string>();
        const hashFn = async (absPath: string) => {
            try {
                return await sha256File(absPath);
            } catch {
                unopened.add(absPath);
                return "";
            }
        };
        let checked = 0;
        const compared = await compareTrees(locals, remote, {
            sizeOnly,
            concurrency,
            hashFn,
            onFile: () => { checked++; progress(`Checking files ${checked}/${locals.length}...`); },
        });
        // What a pair leaves out, it leaves out on both sides. Without --pair
        // it is named: people run that form before they delete the folder.
        const extra = flags.pair === undefined ? compared.extra : compared.extra.filter(e => {
            if (!isExcluded(e.relPath)) return true;
            if (!ignored.includes(e.relPath)) ignored.push(e.relPath);
            return false;
        });
        let results = compared.results;
        let hashWaitedMs = 0;
        // Files that just landed: give dosya a bounded time to hash them.
        // Not with --size-only-ok, which already accepts them as they are.
        if (!acceptSizeOnly && hashWaitSeconds > 0 && results.some(r => r.hashPending)) {
            const settled = await settlePendingHashes(results, new Map(locals.map(l => [pathKey(l.relPath), l])), {
                budgetMs: hashWaitSeconds * 1000,
                relist: listRemote,
                hashFn,
                onWait: (n, waited) => progress(`dosya is still hashing ${n} file(s) that just landed; waiting (${Math.round(waited / 1000)}s of up to ${hashWaitSeconds}s)...`),
            });
            results = settled.results;
            hashWaitedMs = settled.waitedMs;
        }
        progressEnd();

        for (const l of locals) if (unopened.has(l.absPath)) scan.unreadable.push(l.relPath);
        // A file here that lies where the listing shows nothing is not missing
        // on dosya: nobody can tell. The folder is then no longer harmless.
        const unproved = new Set<UncheckedPath>();
        const hiddenBy = (relPath: string): UncheckedPath | undefined => {
            for (let p = relPath; p !== ""; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
                const u = unseen.get(pathKey(p));
                if (u) return u;
            }
            return undefined;
        };
        results = results.filter(r => {
            const u = r.verdict === "missing" ? hiddenBy(r.relPath) : undefined;
            if (u) unproved.add(u);
            return !u && !unopened.has(join(localRoot, r.relPath));
        });
        const localIncomplete = scan.incomplete || unopened.size > 0;

        const summary = summarize(results, extra);
        // What went unchecked can hide a missing file, so it is no success.
        const { unproven, harmless } = uncheckedPaths(scan, { strict, oneFileSystem });
        for (const u of unseen.values()) (strict || unproved.has(u) ? unproven : harmless).push(u);
        const verdict = verifyExitCode(summary, strict, acceptSizeOnly);
        const code = verdict === EXIT.OK && (localIncomplete || unproven.length > 0) ? EXIT.PARTIAL : verdict;
        const problems = results.filter(r => r.verdict === "missing" || r.verdict === "different");

        if (isJson) {
            printJson({
                ok: code === EXIT.OK,
                target: label,
                local: localRoot,
                checked: results.length,
                // A folder that could not be read means some local files were
                // not checked at all; say so rather than imply full coverage.
                local_incomplete: localIncomplete,
                summary,
                // Every local path that was not compared, and why. `ignored`
                // are the ones an ignore rule left out.
                skipped: [...unproven, ...harmless].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
                ignored: ignored.sort(),
                missing: problems.filter(r => r.verdict === "missing").map(r => r.relPath),
                different: problems.filter(r => r.verdict === "different").map(r => ({
                    path: r.relPath, local_size: r.localSize, remote_size: r.remoteSize,
                    ...(r.localHash ? { local_sha256: r.localHash } : {}),
                    ...(r.remoteHash ? { remote_sha256: r.remoteHash } : {}),
                })),
                size_only: results.filter(r => r.verdict === "size-match").map(r => r.relPath),
                // The part of size_only that dosya is still hashing (it landed
                // recently): run verify again later. The rest of size_only
                // has no hash coming.
                hash_pending: results.filter(r => r.verdict === "size-match" && r.hashPending).map(r => r.relPath),
                hash_waited_seconds: Math.round(hashWaitedMs / 1000),
                only_on_dosya: extra.map(e => e.relPath),
            });
        } else {
            log(`Checked ${results.length} file(s) in ${localRoot} against ${label}`);
            log(`  ${summary.identical} identical${sizeOnly ? "" : " (SHA-256)"}`);
            if (sizeOnly) {
                if (summary.size_only > 0) log(`  ${summary.size_only} same size`);
            } else {
                if (summary.hash_pending > 0) log(`  ${summary.hash_pending} same size, dosya is still hashing them`);
                const noHash = summary.size_only - summary.hash_pending;
                if (noHash > 0) log(`  ${noHash} same size, no hash on dosya`);
            }
            log(`  ${summary.different} different`);
            log(`  ${summary.missing} missing on dosya`);
            if (summary.only_on_dosya > 0) log(`  ${summary.only_on_dosya} only on dosya`);
            if (unproven.length + harmless.length > 0) log(`  ${unproven.length + harmless.length} not checked`);
            if (ignored.length > 0) log(`  ${ignored.length} ignored (${ignoredNames(ignored.sort())})`);
            const show = (title: string, rows: string[], print: (line: string) => void = console.error) => {
                if (rows.length === 0) return;
                print(title);
                for (const r of rows.slice(0, LIST_LIMIT)) print(`  ${r}`);
                if (rows.length > LIST_LIMIT) print(`  ...and ${rows.length - LIST_LIMIT} more (use --json for the full list)`);
            };
            show("Missing on dosya:", problems.filter(r => r.verdict === "missing").map(r => r.relPath));
            if (flags.pair === undefined) {
                const missing = problems.filter(r => r.verdict === "missing");
                for (const p of pairsForAdvice()) {
                    if (p.local !== localRoot || p.remoteWorkspaceId !== workspaceId || (p.remoteFolderId || null) !== remoteFolderId) continue;
                    const leftOut = pairExcludes(p);
                    const n = missing.filter(r => leftOut(r.relPath)).length;
                    if (n > 0) console.error(`${n} of the missing files ${n === 1 ? "is" : "are"} left out by the exclude rules of your sync pair ${p.id}. To check this folder the way sync does, run: dosya verify --pair ${p.id}`);
                }
            }
            show("Different:", problems.filter(r => r.verdict === "different").map(r =>
                r.remoteSize !== r.localSize ? `${r.relPath} (local ${r.localSize} bytes, dosya ${r.remoteSize} bytes)` : `${r.relPath} (same size, different SHA-256)`));
            if (!acceptSizeOnly) {
                const waited = hashWaitedMs > 0 ? ` (waited ${Math.round(hashWaitedMs / 1000)}s)` : "";
                show(`Still being hashed on dosya${waited}; they landed recently, run verify again in a few minutes:`,
                    results.filter(r => r.verdict === "size-match" && r.hashPending).map(r => r.relPath));
                show("Matched by size only (not proven identical: dosya has no hash for them):",
                    results.filter(r => r.verdict === "size-match" && !r.hashPending).map(r => r.relPath));
            }
            if (strict) show("Only on dosya:", extra.map(e => e.relPath));
            const row = (u: UncheckedPath) => `${u.path} (${REASON_TEXT[u.reason]})`;
            show("Not checked, so they may not be on dosya:", unproven.map(row));
            // No reason to fail, so routine output that --quiet leaves out.
            show("Not checked:", harmless.map(row), log);
        }

        if (code !== EXIT.OK) process.exit(code);
    } catch (err) {
        progressEnd();
        fatalError(err);
    }
}
