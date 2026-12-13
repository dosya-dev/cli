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
import { Resolver } from "../resolver";
import { loadSyncConfig, pairExcludes } from "../sync/config";
import { scanLocal } from "../sync/scan";
import { SyncRemote, buildRemotePaths } from "../sync/remote";
import { compareTrees, indexRemote, type CompareResult, type LocalFile } from "../compare";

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
  --strict            Also fail on files that exist only on dosya
  --parallel, -c <n>  Files hashed at once (default 4, max 16)
  --json, -j          Output as JSON

Results:
  identical      same size and SHA-256
  size only      same size; dosya has not hashed this file yet
  different      size or SHA-256 differs
  missing        not on dosya at this path
  only on dosya  on dosya but not in the local folder (fine for push-safe)

Exit codes:
  0 every local file is identical
  6 files are missing, different, or only matched by size (dosya has not
    hashed them yet), or a local folder could not be read (with --strict:
    also files only on dosya)
  1 the check could not run (for example, an incomplete listing)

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
    size_only: number;
    different: number;
    missing: number;
    only_on_dosya: number;
}

export function summarize(results: CompareResult[], extra: unknown[]): VerifySummary {
    const s: VerifySummary = { identical: 0, size_only: 0, different: 0, missing: 0, only_on_dosya: extra.length };
    for (const r of results) {
        if (r.verdict === "match") s.identical++;
        else if (r.verdict === "size-match") s.size_only++;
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

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    let localRoot: string;
    let workspaceId: string;
    let remoteFolderId: string | null;
    let excludes: string[] = [];
    let label: string;

    try {
        if (flags.pair !== undefined) {
            const pair = loadSyncConfig().pairs.find(p => p.id === flags.pair);
            if (!pair) fatal(`No such pair: ${flags.pair}. See: dosya sync list`, EXIT.USAGE);
            localRoot = pair.local;
            workspaceId = pair.remoteWorkspaceId;
            remoteFolderId = pair.remoteFolderId;
            excludes = pair.excludes;
            label = `pair ${pair.id}`;
        } else {
            const [localArg, remoteRef] = args;
            if (!localArg || !remoteRef) {
                fatal("Usage: dosya verify <local-dir> <ws_id:remote/path>  (or --pair <id>)", EXIT.USAGE);
            }
            localRoot = resolvePath(localArg);
            const resolved = await new Resolver(client).resolve(remoteRef, {
                workspace: flags.workspace,
                defaultWorkspace: config?.default_workspace,
                expect: "folder",
            });
            workspaceId = resolved.workspaceId;
            remoteFolderId = resolved.id || null;
            label = remoteRef;
        }

        const st = statSync(localRoot, { throwIfNoEntry: false });
        if (!st || !st.isDirectory()) fatal(`Not a directory: ${localRoot}`, EXIT.USAGE);

        progress("Reading the local folder...");
        const scan = await scanLocal(localRoot, pairExcludes({ local: localRoot, excludes }));
        const locals: LocalFile[] = [];
        for (const [relPath, e] of scan.entries) {
            if (!e.isDir) locals.push({ relPath, absPath: join(localRoot, relPath), size: e.size });
        }

        progress("Reading the listing from dosya...");
        const snap = await new SyncRemote(client, workspaceId).snapshot(remoteFolderId, { hashes: !sizeOnly });
        if (snap.truncated) {
            progressEnd();
            fatal("dosya returned an incomplete listing, so the result would not be reliable. Try again in a minute.", EXIT.ERROR);
        }
        const remote = indexRemote(buildRemotePaths(snap.files, snap.folders, remoteFolderId).values());

        let checked = 0;
        const { results, extra } = await compareTrees(locals, remote, {
            sizeOnly,
            concurrency,
            onFile: () => { checked++; progress(`Checking files ${checked}/${locals.length}...`); },
        });
        progressEnd();

        const summary = summarize(results, extra);
        // A local folder that could not be read means files went unchecked.
        const verdict = verifyExitCode(summary, strict, acceptSizeOnly);
        const code = verdict === EXIT.OK && scan.incomplete ? EXIT.PARTIAL : verdict;
        const problems = results.filter(r => r.verdict === "missing" || r.verdict === "different");

        if (isJson) {
            printJson({
                ok: code === EXIT.OK,
                target: label,
                local: localRoot,
                checked: locals.length,
                // A folder that could not be read means some local files were
                // not checked at all; say so rather than imply full coverage.
                local_incomplete: scan.incomplete,
                summary,
                missing: problems.filter(r => r.verdict === "missing").map(r => r.relPath),
                different: problems.filter(r => r.verdict === "different").map(r => ({
                    path: r.relPath, local_size: r.localSize, remote_size: r.remoteSize,
                    ...(r.localHash ? { local_sha256: r.localHash } : {}),
                    ...(r.remoteHash ? { remote_sha256: r.remoteHash } : {}),
                })),
                size_only: results.filter(r => r.verdict === "size-match").map(r => r.relPath),
                only_on_dosya: extra.map(e => e.relPath),
            });
        } else {
            log(`Checked ${locals.length} file(s) in ${localRoot} against ${label}`);
            log(`  ${summary.identical} identical${sizeOnly ? "" : " (SHA-256)"}`);
            if (summary.size_only > 0) log(`  ${summary.size_only} same size${sizeOnly ? "" : ", not hashed on dosya yet"}`);
            log(`  ${summary.different} different`);
            log(`  ${summary.missing} missing on dosya`);
            if (summary.only_on_dosya > 0) log(`  ${summary.only_on_dosya} only on dosya`);
            if (scan.incomplete) console.error("warning: some local folders could not be read, so their files were not checked.");
            const show = (title: string, rows: string[]) => {
                if (rows.length === 0) return;
                console.error(title);
                for (const r of rows.slice(0, LIST_LIMIT)) console.error(`  ${r}`);
                if (rows.length > LIST_LIMIT) console.error(`  ...and ${rows.length - LIST_LIMIT} more (use --json for the full list)`);
            };
            show("Missing on dosya:", problems.filter(r => r.verdict === "missing").map(r => r.relPath));
            show("Different:", problems.filter(r => r.verdict === "different").map(r =>
                r.remoteSize !== r.localSize ? `${r.relPath} (local ${r.localSize} bytes, dosya ${r.remoteSize} bytes)` : `${r.relPath} (same size, different SHA-256)`));
            if (!acceptSizeOnly) {
                show("Matched by size only (not proven identical: dosya has not hashed them yet):",
                    results.filter(r => r.verdict === "size-match").map(r => r.relPath));
            }
            if (strict) show("Only on dosya:", extra.map(e => e.relPath));
        }

        if (code !== EXIT.OK) process.exit(code);
    } catch (err) {
        progressEnd();
        fatalError(err);
    }
}
