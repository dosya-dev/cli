/**
 * Is a local file already safe on dosya? The one answer `verify` and
 * `upload --skip-existing` both use, so the two can never disagree.
 *
 * The server stores the SHA-256 of every file's current bytes
 * (files.content_hash). A file whose hash is not computed yet can only be
 * matched by size, and that is reported as its own, weaker result rather
 * than as a match. The server also says when such a hash is still on its way
 * (`hashPending`), which tells "not hashed yet" from "no hash coming".
 */
import { sha256File } from "./hash";
import { Semaphore } from "./semaphore";
import type { RemoteFile } from "./sync/types";

export interface LocalFile {
    relPath: string;
    absPath: string;
    size: number;
}

export type FileVerdict =
    /** Same path, same size and the same SHA-256 as the server's copy. */
    | "match"
    /** Same path and size; the server has no hash yet (or --size-only). */
    | "size-match"
    /** On the server, but the size or the SHA-256 differs. */
    | "different"
    /** Not on the server at this path. */
    | "missing";

export interface CompareResult {
    relPath: string;
    verdict: FileVerdict;
    localSize: number;
    remoteSize?: number;
    localHash?: string;
    remoteHash?: string;
    /**
     * Only on a "size-match" the server has no hash for: true when the server
     * says the hash is still being computed (the upload just landed), so a
     * later look will settle it. Absent when no hash is coming soon, when the
     * server predates the signal, or with --size-only.
     */
    hashPending?: boolean;
}

/**
 * Paths compare in Unicode NFC. macOS can hand back a decomposed name
 * ("u" + combining diaeresis) for a file the server stores composed ("ü"),
 * and the two are the same name to the person who typed it.
 */
export function pathKey(relPath: string): string {
    return relPath.normalize("NFC");
}

/** relPath (NFC) -> remote file. */
export function indexRemote(remote: Iterable<RemoteFile>): Map<string, RemoteFile> {
    const out = new Map<string, RemoteFile>();
    for (const r of remote) out.set(pathKey(r.relPath), r);
    return out;
}

/**
 * Compare one local file with the server's copy at the same path. The local
 * file is hashed only when there is something to compare it with: same size
 * and a server hash. `hashFn` is injectable for tests.
 */
export async function compareFile(
    local: LocalFile,
    remote: RemoteFile | undefined,
    opts: { sizeOnly?: boolean; hashFn?: (p: string) => Promise<string> } = {},
): Promise<CompareResult> {
    const base = { relPath: local.relPath, localSize: local.size };
    if (!remote) return { ...base, verdict: "missing" };
    if (remote.size !== local.size) {
        return { ...base, verdict: "different", remoteSize: remote.size, ...(remote.contentHash ? { remoteHash: remote.contentHash } : {}) };
    }
    if (opts.sizeOnly || !remote.contentHash) {
        const pending = !opts.sizeOnly && remote.hashPending === true;
        return { ...base, verdict: "size-match", remoteSize: remote.size, ...(pending ? { hashPending: true } : {}) };
    }
    const localHash = await (opts.hashFn ?? sha256File)(local.absPath);
    return {
        ...base,
        verdict: localHash === remote.contentHash ? "match" : "different",
        remoteSize: remote.size,
        localHash,
        remoteHash: remote.contentHash,
    };
}

export interface TreeComparison {
    results: CompareResult[];
    /** Server files under the root with no local file at the same path. */
    extra: { relPath: string; size: number }[];
}

/** Compare a whole local tree with a remote one, hashing a few files at a time. */
export async function compareTrees(
    locals: LocalFile[],
    remote: Map<string, RemoteFile>,
    opts: { sizeOnly?: boolean; concurrency?: number; hashFn?: (p: string) => Promise<string>; onFile?: () => void } = {},
): Promise<TreeComparison> {
    const sem = new Semaphore(Math.max(1, opts.concurrency ?? 4));
    const seen = new Set<string>();
    const results = await Promise.all(locals.map(l => sem.run(async () => {
        const key = pathKey(l.relPath);
        seen.add(key);
        const r = await compareFile(l, remote.get(key), opts);
        opts.onFile?.();
        return r;
    })));
    const extra: { relPath: string; size: number }[] = [];
    for (const [key, r] of remote) if (!seen.has(key)) extra.push({ relPath: r.relPath, size: r.size });
    results.sort((a, b) => a.relPath.localeCompare(b.relPath));
    extra.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return { results, extra };
}
