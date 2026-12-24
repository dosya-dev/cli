import { createClient, type DosyaClient } from "../client";
import { requireAuth } from "../config";
import { ApiError, AuthError, MaintenanceError, NetworkError } from "../errors";
import { printJson, fatal, fatalError, log, targetFailureOutcome, EXIT } from "../output";
import { confirm } from "../prompt";
import { Resolver, type Resolved } from "../resolver";

const HELP = `Delete files or folders on dosya.dev.

Usage: dosya rm <target...> [flags]

<target> may be a file/folder id or a path; multiple targets are allowed.
Files go to the trash (recoverable) unless --permanent is given. Deleting a
folder removes it and moves its files to the trash. A target that is named
twice counts once, and one that is already in the trash is left there: only
--permanent deletes a file for good.

Flags:
  --permanent       Permanently delete files (cannot be undone; files only)
  --force, -f       Skip confirmation prompts
  --workspace, -w   Workspace for path lookups
  --json, -j        Output as JSON

Examples:
  dosya rm file_abc123
  dosya rm reports/old.pdf notes.txt
  dosya rm ws_abc123:archive --force
  dosya rm file_abc123 --permanent --force`;

export function rmHelp(): void {
    console.log(HELP);
}

/**
 * Split resolved file targets ahead of deletion: files with a known
 * workspace batch together (one /api/files/batch-delete call per
 * workspace); files whose workspace is unknown fall back to singles,
 * deleted one at a time via DELETE /api/files/:id - the same call
 * `dosya rm <id>` already makes alone, which needs no workspace at all
 * because the server looks the file's workspace up itself.
 *
 * A bare id resolved with no `-w` flag and no default workspace comes back
 * from resolver.ts with `workspaceId: ""` (deliberately - a raw id is
 * globally unique and addressable without a workspace). Grouping those by
 * that empty string and POSTing `{ workspace_id: "" }` to batch-delete gets
 * rejected by the server ("workspace_id is required"), which is what made
 * `dosya rm a b` fail while `dosya rm a; dosya rm b` worked fine.
 *
 * A lone target ALWAYS takes the single-DELETE path, even when its
 * workspace is known: that answer is about this one file. The batch refuses
 * all of its files for one that is locked, and passes over one it does not
 * delete for another reason. This invariant lives here (not at the call site)
 * so every caller gets it for free instead of having to remember a
 * `files.length > 1` guard themselves.
 */
export function partitionFilesForDelete(files: Resolved[]): { batches: Map<string, string[]>; singles: Resolved[] } {
    const batches = new Map<string, string[]>();
    const singles: Resolved[] = [];

    if (files.length <= 1) {
        singles.push(...files);
        return { batches, singles };
    }

    for (const f of files) {
        if (!f.workspaceId) {
            singles.push(f);
            continue;
        }
        const list = batches.get(f.workspaceId) ?? [];
        list.push(f.id);
        batches.set(f.workspaceId, list);
    }
    return { batches, singles };
}

/** The most ids one batch-delete request may carry; the API refuses more. */
const BATCH_SIZE = 500;
/** A refused batch is asked for again in this many parts, down to single files. */
const PARTS = 8;
/** After this many refusals in a row, the rest of a refused batch is not tried any more. */
const MAX_REFUSALS = 100;

/**
 * Move files of one workspace to the trash with one request. The batch passes
 * over an id it does not delete without a word: already in the trash, in
 * another workspace, not yours. Asked for one by one, each of them gets its answer.
 */
async function deleteBatch(client: DosyaClient, files: Resolved[]): Promise<{ deleted: number; passedOver: Resolved[] }> {
    const res = await client.post<{ ok: boolean; deleted?: number; deleted_ids?: string[] }>(
        "/api/files/batch-delete",
        { workspace_id: files[0].workspaceId, file_ids: files.map(f => f.id) },
    );
    if (!res.deleted_ids) return { deleted: res.deleted ?? files.length, passedOver: [] };
    const moved = new Set(res.deleted_ids);
    return { deleted: moved.size, passedOver: files.filter(f => !moved.has(f.id)) };
}

/** Refused for a lock or a missing permission, before anything was deleted. */
function isRefusal(err: unknown): boolean {
    return (err instanceof AuthError && err.status === 403) || (err instanceof ApiError && err.status === 423);
}

/**
 * Delete one file. A plain DELETE moves a live file to the trash and erases
 * one that is already there, so without --permanent the request says it may
 * only trash.
 */
async function deleteFile(client: DosyaClient, id: string, permanent: boolean): Promise<void> {
    const path = `/api/files/${encodeURIComponent(id)}`;
    if (!permanent) {
        const res = await client.del<{ already_trashed?: boolean }>(`${path}?trash_only=1`);
        if (res.already_trashed) throw new Error("already in the trash, add --permanent to delete it for good");
        return;
    }
    const res = await client.del<{ permanent?: boolean }>(path);
    if (!res.permanent) await client.del(path);
}

/** Delete one folder with everything in it. Never erases one that is already in the trash. */
async function deleteFolder(client: DosyaClient, id: string): Promise<void> {
    const res = await client.del<{ already_trashed?: boolean }>(`/api/folders/${encodeURIComponent(id)}?trash_only=1`);
    if (res.already_trashed) throw new Error("already in the trash. To delete it for good, empty the trash: dosya trash empty");
}

/**
 * For each folder of the list, the other folders of the list that it is in. It
 * goes to the trash with one of those: a DELETE of its own would find it there
 * already, and restoring the outer folder would not bring it back.
 */
async function foldersAround(client: DosyaClient, resolver: Resolver, folders: Resolved[]): Promise<Map<string, string[]>> {
    const around = new Map<string, string[]>(folders.map(f => [f.id, []]));
    if (folders.length < 2) return around;
    for (const f of folders) {
        try {
            let tree = f.workspaceId ? await resolver.tree(f.workspaceId) : null;
            if (!tree?.byId.has(f.id)) {
                // A bare id: its workspace is unknown, or not the default one.
                const { folder } = await client.get<{ folder: { workspace_id: string } }>(`/api/folders/${encodeURIComponent(f.id)}`);
                tree = await resolver.tree(folder.workspace_id);
            }
            const seen = new Set([f.id]);
            for (let p = tree.byId.get(f.id)?.parent_id; p && !seen.has(p); p = tree.byId.get(p)?.parent_id) {
                if (around.has(p)) around.get(f.id)!.push(p);
                seen.add(p);
            }
        } catch {
            // Not there, or not ours to look at: its own DELETE says so.
        }
    }
    return around;
}

/** Paused, unreachable, or a dead key: every further target would fail the same way. */
function endsTheRun(err: unknown): boolean {
    return err instanceof MaintenanceError || err instanceof NetworkError || (err instanceof AuthError && err.status === 401);
}

export async function rm(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { rmHelp(); return; }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    if (args.length === 0) {
        fatal("Target required. Usage: dosya rm <target...>", EXIT.USAGE);
    }

    const isPermanent = flags.permanent !== undefined;
    const isForce = flags.force !== undefined;
    const isJson = flags.json !== undefined;

    const resolver = new Resolver(client);
    let targets: Resolved[];
    let repeats: number;
    try {
        ({ targets, repeats } = await resolver.resolveDistinct(args, {
            workspace: flags.workspace,
            defaultWorkspace: config?.default_workspace,
            eitherKind: true,
        }));
    } catch (err) {
        return fatalError(err);
    }

    const root = targets.find(t => t.id === "");
    if (root) {
        fatal(`One target is the whole workspace ${root.workspaceId}, so nothing was deleted. Name the files or folders in it, for example: dosya rm ${root.workspaceId}:reports/old.pdf`, EXIT.USAGE);
    }

    const files = targets.filter(t => t.type === "file");
    const folders = targets.filter(t => t.type === "folder");

    if (isPermanent && folders.length > 0) {
        fatal("--permanent applies to files only; delete folders without it.", EXIT.USAGE);
    }

    const around = await foldersAround(client, resolver, folders);

    if (!isJson && repeats > 0) log(`Skipped ${repeats} repeated target${repeats === 1 ? "" : "s"}.`);

    // Confirm destructive actions: any permanent file delete, or any folder
    // delete (folders are removed recursively).
    if (isPermanent && files.length > 0) {
        const ok = await confirm(`Permanently delete ${files.length} file(s)? This cannot be undone.`, { force: isForce });
        if (ok === null) fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
        if (!ok) { log("Cancelled."); return; }
    } else if (folders.length > 0) {
        const ok = await confirm(`Delete ${folders.length} folder(s) and move their files to trash?`, { force: isForce });
        if (ok === null) fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
        if (!ok) { log("Cancelled."); return; }
    }

    let deleted = 0;
    let notTried = 0;
    let stopped = false;
    const failures: { target: string; error: string }[] = [];
    const errors: unknown[] = [];
    /** Run the delete of `count` targets; a failure is recorded and does not stop the others. */
    const attempt = async (target: string, count: number, run: () => Promise<number>): Promise<void> => {
        if (stopped) { notTried += count; return; }
        try {
            deleted += await run();
        } catch (err) {
            failures.push({ target, error: (err as Error).message });
            errors.push(err);
            stopped = endsTheRun(err);
        }
    };

    // Files: batch-delete groups with a known workspace (grouped by
    // workspace), else a single DELETE per file (with the second DELETE for
    // --permanent) - including files whose workspace is unknown, which can
    // never go through the batch endpoint. See partitionFilesForDelete.
    // Before the folders: a file inside one of them must not be met again
    // once its folder has taken it to the trash.
    const { batches, singles } = partitionFilesForDelete(files);
    const byId = new Map(files.map(f => [f.id, f]));
    let refusals = 0;
    let gaveUp = false;
    for (const ids of batches.values()) {
        for (let i = 0; i < ids.length; i += BATCH_SIZE) {
            // One request for each part. A refused one is added again in smaller parts.
            const parts = [ids.slice(i, i + BATCH_SIZE).map(id => byId.get(id)!)];
            for (const part of parts) {
                if (part !== parts[0] && refusals >= MAX_REFUSALS) { gaveUp = true; notTried += part.length; continue; }
                await attempt(part.length === 1 ? part[0].name : `${part.length} files`, part.length, async () => {
                    try {
                        if (part.length === 1) {
                            await deleteFile(client, part[0].id, isPermanent);
                            refusals = 0;
                            return 1;
                        }
                        const batch = await deleteBatch(client, part);
                        refusals = 0;
                        singles.push(...(isPermanent ? part : batch.passedOver));
                        return isPermanent ? 0 : batch.deleted;
                    } catch (err) {
                        if (!isRefusal(err)) throw err;
                        refusals++;
                        if (part.length === 1) throw err;
                        // One file is enough for that, and the answer does not say
                        // which. The parts without it can go, and it ends up alone.
                        const size = Math.ceil(part.length / PARTS);
                        for (let j = 0; j < part.length; j += size) parts.push(part.slice(j, j + size));
                        return 0;
                    }
                });
            }
        }
    }
    for (const f of singles) {
        await attempt(f.name, 1, async () => { await deleteFile(client, f.id, isPermanent); return 1; });
    }

    // Folders: one DELETE each (recursive soft-delete server-side), the outer
    // ones first. One inside a folder that went has gone with it.
    const gone = new Set<string>();
    let withParent = 0;
    const depth = (f: Resolved) => around.get(f.id)!.length;
    for (const fld of [...folders].sort((a, b) => depth(a) - depth(b))) {
        if (around.get(fld.id)!.some(id => gone.has(id))) { withParent++; continue; }
        await attempt(fld.name, 1, async () => { await deleteFolder(client, fld.id); gone.add(fld.id); return 1; });
    }

    // A paused service exits 75 and --json carries the standard failure
    // fields, as every other command does; see targetFailureOutcome.
    const outcome = failures.length > 0 ? targetFailureOutcome(failures, errors, deleted) : null;
    if (isJson) {
        printJson({
            ...(outcome ? outcome.json : { ok: true }), deleted, permanent: isPermanent, failures,
            ...(repeats > 0 ? { repeats_skipped: repeats } : {}),
            ...(withParent > 0 ? { deleted_with_parent: withParent } : {}),
            ...(notTried > 0 ? { not_tried: notTried } : {}),
        });
    } else {
        for (const fail of failures) console.error(`Failed: ${fail.target}: ${fail.error}`);
        if (notTried > 0) console.error(`${notTried} more target(s) were not tried.${gaveUp ? ` We stop after ${MAX_REFUSALS} refusals in a row.` : ""}`);
        if (withParent > 0) log(`${withParent} folder(s) inside another folder on the list went with it.`);
        log(isPermanent ? `Permanently deleted ${deleted} item(s).` : `Deleted ${deleted} item(s) (recoverable).`);
    }

    if (outcome) process.exit(outcome.exitCode);
}
