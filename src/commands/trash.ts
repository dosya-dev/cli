import { apiErrorCode, createClient, DosyaClient } from "../client";
import { requireAuth } from "../config";
import { ApiError, connectionDropped, httpErrorMessage, mayHaveArrived, NetworkError } from "../errors";
import { printTable, printJson, timeAgo, fatal, fatalError, log, targetFailureOutcome, EXIT } from "../output";
import { confirm } from "../prompt";
import { getLongTimeout, onInterrupt } from "../runtime";
import { formatBytes } from "@dosya-dev/shared";

const HELP = `Manage the trash (soft-deleted files and folders) on dosya.dev.

Usage:
  dosya trash list                     List files and folders in the trash
  dosya trash restore <id-or-name...>  Restore files or folders from the trash
  dosya trash empty [--force]          Permanently delete everything in the trash

Deleted files and folders aren't in the folder tree, so restore takes ids or
exact names as shown by 'dosya trash list'. Restoring a folder brings back
everything that was deleted with it.

What somebody restores while 'empty' runs is left alone or put back. That can
fail when the trash is emptied twice at the same moment, by a second run or in
the app: a restored item can then still be deleted for good. When the connection
drops just then, a restored item may be left in the trash. We tell you how to
restore it; do that before you empty the trash again.

Flags:
  --workspace, -w <id>   Workspace (or set a default)
  --force, -f            Skip the confirmation on 'empty'
  --json, -j             Output as JSON

Examples:
  dosya trash list -w ws_abc123
  dosya trash restore file_abc123
  dosya trash empty --force`;

export function trashHelp(): void {
    console.log(HELP);
}

interface TrashFile {
    id: string;
    name: string;
    size_bytes: number;
    deleted_at: number | null;
}

interface TrashFolder {
    id: string;
    name: string;
    deleted_at: number | null;
    file_count: number;
    total_size_bytes: number;
}

/** What the trash shows. `lockedHidden`: it has items from a locked folder too, and leaves them out. */
interface Trash {
    files: TrashFile[];
    folders: TrashFolder[];
    lockedHidden: boolean;
}

/** For a trash that leaves something out. Without it "Trash is empty." would not be true. */
const LOCKED_ITEMS_NOTE = "Some items are not shown because they were deleted from a locked folder. Unlock the folder in the web app to see them.";
/** The same for --json, only when it is so. */
const lockedItemsField = (trash: Trash) => (trash.lockedHidden ? { locked_items_hidden: true } : {});

/** Files per trash page; the listing caps per_page at this. */
export const TRASH_PAGE_SIZE = 500;
/** A ceiling on pages read, so a server that never stops paging cannot loop forever. */
const MAX_TRASH_PAGES = 10_000;

/**
 * Every trashed file and folder, across all pages.
 *
 * Only the first page used to be read, so `trash empty` on a trash of 620
 * files deleted 500, exited 0 and said nothing about the 120 left. The whole
 * listing is read before anything is deleted: deleting while paging by OFFSET
 * would shift later items onto pages already read and skip them.
 */
export async function fetchTrash(client: DosyaClient, workspaceId: string): Promise<Trash> {
    const files: TrashFile[] = [];
    const seen = new Set<string>();
    let folders: TrashFolder[] = [];
    let lockedHidden = false;
    for (let page = 1; page <= MAX_TRASH_PAGES; page++) {
        const params = new URLSearchParams({ workspace_id: workspaceId, deleted: "1", per_page: String(TRASH_PAGE_SIZE), page: String(page) });
        const data = await client.get<{
            ok: boolean;
            files?: TrashFile[];
            folders?: TrashFolder[];
            pagination?: { page?: number; total_pages?: number };
            locked_items_hidden?: boolean;
        }>(`/api/files?${params}`);
        const batch = data.files ?? [];
        // Each page only speaks for itself.
        if (data.locked_items_hidden) lockedHidden = true;
        // Folders are not paged; the first response carries them all.
        if (page === 1) folders = data.folders ?? [];
        let added = 0;
        for (const f of batch) {
            if (seen.has(f.id)) continue;
            seen.add(f.id);
            files.push(f);
            added++;
        }
        const totalPages = data.pagination?.total_pages;
        if (typeof totalPages === "number") {
            if (page >= totalPages) break;
        } else if (batch.length < TRASH_PAGE_SIZE) {
            break; // an API without pagination info: a short page is the last
        }
        // Nothing new: the server is repeating itself. An empty page is not
        // that, its files can all be hidden from this member.
        if (batch.length > 0 && added === 0) break;
    }
    return { files, folders, lockedHidden };
}

async function trashList(client: DosyaClient, workspaceId: string, flags: Record<string, string>): Promise<void> {
    const shown = await fetchTrash(client, workspaceId);
    const { files, folders } = shown;
    if (flags.json !== undefined) {
        printJson({ ok: true, files, folders, ...lockedItemsField(shown) });
        return;
    }
    if (files.length === 0 && folders.length === 0) {
        log(shown.lockedHidden ? LOCKED_ITEMS_NOTE : "Trash is empty.");
        return;
    }
    printTable(
        ["KIND", "NAME", "SIZE", "DELETED", "ID"],
        [
            ...folders.map(f => ["folder", f.name, `${f.file_count} item${f.file_count === 1 ? "" : "s"}`, f.deleted_at ? timeAgo(f.deleted_at) : "-", f.id]),
            ...files.map(f => ["file", f.name, formatBytes(f.size_bytes), f.deleted_at ? timeAgo(f.deleted_at) : "-", f.id]),
        ],
    );
    // Not on stdout: a script reads the table there.
    if (shown.lockedHidden) console.error(LOCKED_ITEMS_NOTE);
}

type TrashEntry = ({ kind: "file" } & TrashFile) | ({ kind: "folder" } & TrashFolder);

const pathOf = (item: TrashEntry) => `/api/${item.kind}s/${encodeURIComponent(item.id)}`;

/**
 * Ask for one item: is it "live", or "missing"? A file in the trash is missing
 * there too, a folder is not. Null when the answer does not tell.
 */
async function whereIs(client: DosyaClient, item: TrashEntry): Promise<"live" | "missing" | null> {
    type Found = { id?: string; is_deleted?: number };
    try {
        const { status, data } = await client.request<{ file?: Found; folder?: Found; raw?: unknown }>(pathOf(item));
        // Only the API knows. A page of something in between says nothing about the item.
        if (status === 404) return data.raw ? "missing" : null;
        const found = data[item.kind];
        return found?.id === item.id && !found.is_deleted ? "live" : null;
    } catch {
        return null;
    }
}

/**
 * Restore one item. "gone": it was deleted for good.
 *
 * The client asks again when an answer got lost, and the second answer then
 * says that there is nothing to restore. Somebody else can have been quicker
 * too. So where the answer leaves that open we look once whether the item is
 * live. Any other refusal means that nothing happened.
 */
async function restoreItem(client: DosyaClient, item: TrashEntry): Promise<"live" | "gone"> {
    let problem: unknown;
    let notFound = false;
    try {
        // PUT with no body un-deletes the file or folder.
        const { ok, status, data } = await client.request<{ error?: string; raw?: unknown }>(pathOf(item), { method: "PUT" });
        if (ok) return "live";
        problem = new ApiError(data.error || httpErrorMessage(status), status, apiErrorCode(data));
        if (status !== 404 && status !== 400) throw problem;
        notFound = status === 404 && data.raw !== undefined;
    } catch (err) {
        if (!problem && mayHaveArrived(err)) problem = err;
        else throw err;
    }
    const found = await whereIs(client, item);
    if (found === "live") return "live";
    // A file that is still in the trash would have been found by the PUT.
    if (found === "missing" && (item.kind === "folder" || notFound)) return "gone";
    throw problem;
}

async function trashRestore(client: DosyaClient, workspaceId: string, refs: string[], flags: Record<string, string>): Promise<void> {
    if (refs.length === 0) {
        fatal("Usage: dosya trash restore <id-or-name...>", EXIT.USAGE);
    }
    const shown = await fetchTrash(client, workspaceId);
    const entries: TrashEntry[] = [
        ...shown.folders.map(f => ({ kind: "folder" as const, ...f })),
        ...shown.files.map(f => ({ kind: "file" as const, ...f })),
    ];
    const byId = new Map(entries.map(e => [e.id, e]));

    let restored = 0;
    const failures: { target: string; error: string }[] = [];
    const errors: unknown[] = [];
    // An id and a name can be the same item. Asked for again, the server no
    // longer finds it in the trash and the run would end as a failure.
    const seen = new Set<string>();

    for (const ref of refs) {
        let match = byId.get(ref);
        if (!match) {
            const named = entries.filter(e => e.name === ref);
            if (named.length === 1) {
                match = named[0];
            } else if (named.length > 1) {
                failures.push({ target: ref, error: `ambiguous - ids: ${named.map(n => n.id).join(", ")}` });
                errors.push(undefined);
                continue;
            }
        }
        if (!match) {
            failures.push({ target: ref, error: shown.lockedHidden ? `not found in trash. ${LOCKED_ITEMS_NOTE}` : "not found in trash" });
            errors.push(undefined);
            continue;
        }
        if (seen.has(match.id)) continue;
        seen.add(match.id);
        try {
            if (await restoreItem(client, match) === "live") {
                restored++;
                continue;
            }
            failures.push({ target: ref, error: "not found in trash" });
            errors.push(undefined);
        } catch (err) {
            failures.push({ target: ref, error: (err as Error).message });
            errors.push(err);
        }
    }

    // A paused service exits 75 and --json carries the standard failure
    // fields, as every other command does; see targetFailureOutcome.
    const outcome = failures.length > 0 ? targetFailureOutcome(failures, errors, restored) : null;
    if (flags.json !== undefined) {
        printJson({ ...(outcome ? outcome.json : { ok: true }), restored, failures });
    } else {
        for (const f of failures) console.error(`Failed: ${f.target}: ${f.error}`);
        log(`Restored ${restored} item${restored === 1 ? "" : "s"}.`);
    }
    if (outcome) process.exit(outcome.exitCode);
}

/** The answer to one permanent delete. A folder that is too large for one request says `complete: false`. */
interface EraseAnswer {
    error?: string;
    permanent?: boolean;
    complete?: boolean;
    remaining?: number;
    files_affected?: number;
    /** Only for a refusal: its whole body, when the API itself sent one. */
    raw?: unknown;
}

/** How often one folder is asked for before we stop. The web app stops there too. */
const MAX_FOLDER_STEPS = 50;

/** Every move to the trash ends the share links of an item, and a restore does not bring them back. */
const LINKS_ENDED = "so share links made in the meantime have to be made again.";

/** Say something when the run is stopped with Ctrl+C. "Interrupted." follows on a line of its own. */
function sayOnInterrupt(text: string): () => void {
    return onInterrupt(() => { process.stderr.write(`\n${text}`); });
}

/** A message as a sentence, so that another one can follow it. */
const sentence = (message: string) => (/[.!?]$/.test(message) ? message : `${message}.`);

/** For a restored item that the server moved to the trash again and that we could not put back. */
class NotPutBack extends Error {}

/** For a DELETE without an answer: the item may be in the trash, live or gone. The second look at the trash can tell. */
class Unanswered extends Error {
    /** `erased`: how many files of a large folder were gone before. `settled`: ends what a Ctrl+C says about the item. */
    constructor(message: string, cause: unknown, readonly erased: number, readonly settled: () => void) {
        super(message, { cause });
    }
}

const howToRestore = (item: TrashEntry, workspaceId: string) => `To restore it: dosya trash restore ${item.id} -w ${workspaceId}`;
const mayBeBack = (item: TrashEntry, workspaceId: string) => `If somebody had just restored it, it may be in the trash again. ${howToRestore(item, workspaceId)}`;

const restoredAfter = (erased: number) => (erased === 0 ? "restored while this ran" : `restored while this ran, after ${erased} of its files had been deleted for good`);
const goneMeanwhile = (erased: number) => new Error(`${restoredAfter(erased)}, but the server moved it to the trash again, and somebody else deleted it for good before we could put it back.`);

/**
 * Put back a restored item that the server moved to the trash again. When that
 * fails it is still there, so a Ctrl+C later in the run has to say it too.
 * A large folder that had lost files by then is a failure all the same.
 */
async function putBack(client: DosyaClient, workspaceId: string, item: TrashEntry, erased: number): Promise<"put_back" | "gone"> {
    const restored = restoredAfter(erased);
    const done = sayOnInterrupt(`"${item.name}" was restored while this ran, but the server moved it to the trash again, and we may not have put it back. ${howToRestore(item, workspaceId)}`);
    let now: "live" | "gone";
    try {
        now = await restoreItem(client, item);
        done();
    } catch (err) {
        throw new NotPutBack(`${restored}, but the server moved it to the trash again and we could not put it back (${(err as Error).message}).`, { cause: err });
    }
    if (now === "gone") return "gone";
    if (erased > 0) throw new Error(`${restored}. The rest was moved to the trash once more and put back, ${LINKS_ENDED}`);
    return "put_back";
}

/**
 * One DELETE for an item that should still be in the trash, or null when the
 * API does not find it. A plain DELETE on a live item moves it to the trash;
 * `if_trashed` tells a server that knows it to leave the item alone instead.
 * One step of a large folder can take minutes. Five is the most we can wait:
 * Bun drops a silent request by then.
 */
async function eraseOnce(client: DosyaClient, item: TrashEntry): Promise<EraseAnswer | null> {
    const res = await client.request<EraseAnswer>(`${pathOf(item)}?if_trashed=1`, {
        method: "DELETE",
        timeout: item.kind === "folder" ? getLongTimeout(300_000) : undefined,
    });
    // Without a body of the API it is the page of something in between, which knows nothing about the item.
    if (res.status === 404 && res.data.raw) return null;
    if (!res.ok) throw new ApiError(res.data.error || httpErrorMessage(res.status), res.status, apiErrorCode(res.data));
    return res.data;
}

/**
 * Erase one item of the trash. "gone": it was not there any more, a folder
 * above it or somebody else took it along. "kept": somebody had restored it,
 * and it was left alone. "put_back": the same with a server without
 * `if_trashed`, which had moved it to the trash again by then.
 *
 * A very large folder goes in steps, and we ask again until the server says
 * that it is done. No request follows an answer that leaves open whether the
 * item is still in the trash: it could erase what somebody restored.
 */
export async function eraseItem(client: DosyaClient, workspaceId: string, item: TrashEntry): Promise<"purged" | "gone" | "kept" | "put_back"> {
    let erased = 0;
    let left = "";
    for (let step = 0; step < MAX_FOLDER_STEPS; step++) {
        const answered = sayOnInterrupt(`Stopped while "${item.name}" was being deleted. ${mayBeBack(item, workspaceId)}`);
        let answer: EraseAnswer | null;
        let open = false;
        try {
            answer = await eraseOnce(client, item);
        } catch (err) {
            if (err instanceof ApiError && err.code === "not_in_trash") {
                if (erased === 0) return "kept";
                throw new Error(`${restoredAfter(erased)}. We left the rest alone.`);
            }
            // A 5xx too: the server can have failed after it did its part.
            open = mayHaveArrived(err) || (err instanceof ApiError && err.status >= 500);
            // A dropped connection comes with a hint for programmers.
            const message = connectionDropped(err) ? "The connection dropped before we got an answer." : (err as Error).message;
            const told = erased === 0 ? message : `${sentence(message)} ${left}`;
            if (open) throw new Unanswered(told, err, erased, answered);
            throw erased === 0 ? err : new Error(told, { cause: err });
        } finally {
            if (!open) answered();
        }
        if (!answer) return "gone";
        if (answer.permanent !== true) {
            // A server without `if_trashed`: the item had been restored, and
            // this moved it to the trash again. The next DELETE would erase it.
            const end = await putBack(client, workspaceId, item, erased);
            // An answer without `permanent` leaves open what the DELETE did, and this settles it.
            if (end === "gone" && answer.permanent !== undefined) throw goneMeanwhile(erased);
            return end;
        }
        // Without `complete` it is a file, or a server that does it all in one request.
        if (answer.complete !== false) return "purged";
        const { files_affected: gone = 0, remaining } = answer;
        erased += gone;
        left = `${remaining === 1 ? "1 file is" : `${remaining ?? "Some"} files are`} still in it. Run the command again.`;
        if (gone === 0) break;
    }
    throw new Error(left);
}

async function trashEmpty(client: DosyaClient, workspaceId: string, flags: Record<string, string>): Promise<void> {
    const shown = await fetchTrash(client, workspaceId);
    const { files, folders } = shown;
    const itemCount = files.length + folders.length;
    if (itemCount === 0) {
        if (flags.json !== undefined) printJson({ ok: true, purged: 0, kept: 0, put_back: 0, remaining: 0, failures: [], ...lockedItemsField(shown) });
        else log(shown.lockedHidden ? LOCKED_ITEMS_NOTE : "Trash is already empty.");
        return;
    }
    const total = files.reduce((s, f) => s + f.size_bytes, 0) + folders.reduce((s, f) => s + f.total_size_bytes, 0);
    const ok = await confirm(
        `Permanently delete ${itemCount} item(s) (${formatBytes(total)}) from trash? This cannot be undone.`,
        { force: flags.force !== undefined },
    );
    if (ok === null) fatal("Cannot prompt for confirmation in non-interactive mode. Use --force to skip.", EXIT.USAGE);
    if (!ok) { log("Cancelled."); return; }

    let purged = 0;
    let kept = 0;
    let putBackCount = 0;
    const gone: TrashEntry[] = [];
    const failed: { item: TrashEntry; err: Error }[] = [];
    // Folders too, each with everything swept in with it. Without them "empty"
    // left every trashed folder behind while claiming the trash was empty.
    const items: TrashEntry[] = [
        ...files.map(f => ({ ...f, kind: "file" as const })),
        ...folders.map(f => ({ ...f, kind: "folder" as const })),
    ];
    for (const item of items) {
        try {
            const end = await eraseItem(client, workspaceId, item);
            if (end === "purged") purged++;
            else if (end === "gone") gone.push(item);
            else kept++;
            if (end === "put_back") putBackCount++;
        } catch (err) {
            failed.push({ item, err: err as Error });
        }
    }

    // Say if anything is still there (a failure above, or an item trashed
    // while this ran) instead of implying the trash is empty.
    let left: Trash | null = null;
    try {
        left = await fetchTrash(client, workspaceId);
    } catch {
        // The purge itself already happened; an unreadable recount is not
        // fatal. But then we do not know what is left, and must not say 0.
    }
    const inTrash = new Map([...(left?.files ?? []), ...(left?.folders ?? [])].map(f => [f.id, f]));
    const failures: { target: string; error: string }[] = [];
    const errors: unknown[] = [];
    for (const { item, err: first } of failed) {
        let err = first;
        let more = "";
        if (first instanceof Unanswered) {
            first.settled();
            const listed = inTrash.get(item.id);
            if (listed && listed.deleted_at !== item.deleted_at) {
                // It went to the trash once more since the first look, so it
                // had been restored and our DELETE moved it there.
                try {
                    const end = await putBack(client, workspaceId, item, first.erased);
                    inTrash.delete(item.id);
                    if (end === "put_back") {
                        kept++;
                        putBackCount++;
                        continue;
                    }
                    err = goneMeanwhile(first.erased);
                } catch (e) {
                    err = e as Error;
                    if (!(err instanceof NotPutBack)) inTrash.delete(item.id);
                }
            } else if (!listed) {
                // Listed as it was, nobody had restored it. Not listed, we cannot tell.
                more = ` ${mayBeBack(item, workspaceId)}`;
            }
        }
        if (err instanceof NotPutBack) {
            more = inTrash.has(item.id) ? ` ${howToRestore(item, workspaceId)}` : ` We do not know where it is now. To look for it: dosya trash list -w ${workspaceId}`;
        }
        failures.push({ target: item.name, error: more ? sentence(err.message) + more : err.message });
        // The exit code goes by what the server or the network said.
        errors.push(err instanceof NetworkError ? err : err.cause ?? err);
    }
    for (const item of gone) {
        if (left && !inTrash.has(item.id)) {
            purged++;
            continue;
        }
        failures.push({
            target: item.name,
            error: left
                ? "the server does not find it, although it is still in the trash. Run the command again."
                : "the server did not find it, and we could not check whether it is still in the trash. Run the command again.",
        });
        errors.push(undefined);
    }
    const remaining = left && inTrash.size;

    // A paused service exits 75 and --json carries the standard failure
    // fields, as every other command does; see targetFailureOutcome.
    const outcome = failures.length > 0 ? targetFailureOutcome(failures, errors, purged) : null;
    if (flags.json !== undefined) {
        printJson({ ...(outcome ? outcome.json : { ok: true }), purged, kept, put_back: putBackCount, remaining, failures, ...lockedItemsField(left ?? shown) });
    } else {
        for (const f of failures) console.error(`Failed: ${f.target}: ${f.error}`);
        log(`Permanently deleted ${purged} item${purged === 1 ? "" : "s"}.`);
        const alone = kept - putBackCount;
        if (alone > 0) log(alone === 1 ? "1 item was restored while this ran, so we left it alone." : `${alone} items were restored while this ran, so we left them alone.`);
        if (putBackCount > 0) log(`${putBackCount === 1 ? "1 item was restored while this ran: it was" : `${putBackCount} items were restored while this ran: they were`} moved to the trash once more and put back, ${LINKS_ENDED}`);
        if (remaining === null) log("We could not check what is still in the trash.");
        else if (remaining > 0) log(`${remaining} item${remaining === 1 ? "" : "s"} still in the trash.`);
        if ((left ?? shown).lockedHidden) log(LOCKED_ITEMS_NOTE);
    }
    if (outcome) process.exit(outcome.exitCode);
}

export async function trash(args: string[], flags: Record<string, string>): Promise<void> {
    const sub = args[0];
    if (flags.help !== undefined || sub === undefined) {
        trashHelp();
        if (sub === undefined && flags.help === undefined) process.exit(EXIT.USAGE);
        return;
    }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const workspaceId = flags.workspace || config?.default_workspace;
    if (!workspaceId) {
        fatal("Workspace ID required. Use --workspace <id> or set a default: dosya config set default_workspace <id>", EXIT.USAGE);
    }

    try {
        if (sub === "list") return await trashList(client, workspaceId, flags);
        if (sub === "restore") return await trashRestore(client, workspaceId, args.slice(1), flags);
        if (sub === "empty") return await trashEmpty(client, workspaceId, flags);
        fatal(`Unknown subcommand: trash ${sub}. Usage: dosya trash list|restore|empty`, EXIT.USAGE);
    } catch (err) {
        fatalError(err);
    }
}
