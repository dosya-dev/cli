/**
 * Path / name addressing.
 *
 * Turns a human reference into a concrete `{ type, id, workspaceId }`. Accepts:
 *   - `ws_id:folder/sub/name.ext`   (explicit workspace)
 *   - `folder/sub/name.ext`         (workspace from --workspace / default)
 *   - `file_…` / `fld_…` / `ws_…`   (raw ids, passed through - no network)
 *
 * ID prefixes are the real ones minted by the API: files `file_`, folders
 * `fld_`, workspaces `ws_`.
 */

import { DosyaClient } from "./client";
import { ApiError, AuthError } from "./errors";

export type RefType = "file" | "folder";

export interface Resolved {
    type: RefType;
    /** File/folder id. Empty string means the workspace root folder. */
    id: string;
    workspaceId: string;
    name: string;
}

export interface FolderNode {
    id: string;
    name: string;
    parent_id: string | null;
    file_count?: number;
}

export interface ResolveOptions {
    workspace?: string;
    defaultWorkspace?: string;
    expect?: RefType;
    /**
     * The command acts on files and folders alike, so a path that is both does
     * not say which one is meant and is refused. Without this the file is
     * taken, which is right for a command that has no use for a folder.
     */
    eitherKind?: boolean;
}

export class ResolveError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ResolveError";
    }
}

/** Whole-reference id: `file_…`, `fld_…`, or `ws_…`. */
const ID_RE = /^(file|fld|ws)_[A-Za-z0-9]+$/;
const WS_RE = /^ws_[A-Za-z0-9]+$/;

/** True if a path segment contains a `*` or `?` wildcard. */
export function hasGlob(segment: string): boolean {
    return /[*?]/.test(segment);
}

/** Compile a single-segment glob (`*`, `?`) to an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
    let re = "";
    for (const c of glob) {
        if (c === "*") re += "[^/]*";
        else if (c === "?") re += "[^/]";
        else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
}

export interface ParsedRef {
    workspaceId: string | null;
    segments: string[];
    rawId: { type: RefType; id: string } | null;
}

/**
 * Split a reference into a workspace, path segments, and (if it *is* an id) the
 * raw id. Pure - no network. Workspace precedence: explicit `ws_…:` prefix >
 * `opts.workspace` > `opts.defaultWorkspace`.
 */
export function parseRef(ref: string, opts: { workspace?: string; defaultWorkspace?: string }): ParsedRef {
    let workspaceId = opts.workspace || opts.defaultWorkspace || null;
    let rest = ref;

    // Optional `ws_id:` prefix. Only a real workspace id counts, so a filename
    // that happens to contain a colon is left untouched.
    const colon = ref.indexOf(":");
    if (colon !== -1 && WS_RE.test(ref.slice(0, colon))) {
        workspaceId = ref.slice(0, colon);
        rest = ref.slice(colon + 1);
    }

    // A bare id as the whole (post-prefix) reference.
    if (ID_RE.test(rest)) {
        if (rest.startsWith("ws_")) {
            // A workspace id addresses that workspace's root folder.
            return { workspaceId: rest, segments: [], rawId: { type: "folder", id: "" } };
        }
        return {
            workspaceId,
            segments: [],
            rawId: { type: rest.startsWith("file_") ? "file" : "folder", id: rest },
        };
    }

    // Tolerate a leading `./` or `/` - paths are always workspace-root-relative.
    rest = rest.replace(/^\.?\//, "");
    const segments = rest.length ? rest.split("/").filter(s => s.length > 0) : [];
    return { workspaceId, segments, rawId: null };
}

export interface FolderIndex {
    /** Every folder with that path: two folders can share one. */
    pathToIds: Map<string, string[]>;
    idToPath: Map<string, string>;
    byId: Map<string, FolderNode>;
}

/** Build root-relative `/`-joined path indexes from a flat folder list. */
export function buildFolderIndex(folders: FolderNode[]): FolderIndex {
    const byId = new Map(folders.map(f => [f.id, f]));
    const idToPath = new Map<string, string>();

    function pathOf(f: FolderNode, seen: Set<string>): string {
        const cached = idToPath.get(f.id);
        if (cached !== undefined) return cached;
        if (seen.has(f.id)) return f.name; // defensive: never loop on a cycle
        seen.add(f.id);
        const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
        const p = parent ? `${pathOf(parent, seen)}/${f.name}` : f.name;
        idToPath.set(f.id, p);
        return p;
    }

    for (const f of folders) pathOf(f, new Set());

    const pathToIds = new Map<string, string[]>();
    for (const [id, p] of idToPath) {
        const ids = pathToIds.get(p);
        if (ids) ids.push(id);
        else pathToIds.set(p, [id]);
    }
    return { pathToIds, idToPath, byId };
}

/** The refusal for a path that names more than one thing. */
function ambiguous(path: string, fileIds: string[], folderIds: string[]): ResolveError {
    const list = (kind: RefType, ids: string[]) =>
        ids.length > 0 ? [`${kind} id${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}`] : [];
    const matches = [...list("file", fileIds), ...list("folder", folderIds)].join(" and ");
    return new ResolveError(`"${path}" is ambiguous - matches ${matches}. Use an id.`);
}

/** The id of the one folder with this path. */
function folderAt(idx: FolderIndex, path: string, workspaceId: string): string {
    const ids = idx.pathToIds.get(path) ?? [];
    if (ids.length === 0) throw new ResolveError(`No such folder: "${path}" in workspace ${workspaceId}.`);
    if (ids.length > 1) throw ambiguous(path, [], ids);
    return ids[0];
}

interface FileRow {
    id: string;
    name: string;
}

/** One page of GET /api/files, as far as a lookup reads it. */
interface FilePage {
    files?: FileRow[];
    pagination?: { total_pages?: number; next_cursor?: string | null };
}

/** Asks for one page of a listing; `at` says which one. */
type ReadPage = (at: Record<string, string>) => Promise<FilePage>;

/** Files per page; the listing caps per_page at this. */
const PAGE_SIZE = 500;
/** A ceiling on pages read, so a server that never stops paging cannot loop forever. */
const MAX_PAGES = 10_000;

/**
 * Every file of a listing, from its first page on, or null when the server
 * repeats itself instead of coming to an end.
 *
 * Pages by cursor: with page numbers, a file nobody touched can fall between
 * two pages while others are renamed or deleted. A server that does not know
 * the cursor sends no `next_cursor`, and is paged by number.
 */
async function readToEnd(read: ReadPage, first: FilePage): Promise<FileRow[] | null> {
    const files = new Map<string, FileRow>();

    let data = first;
    const cursors = new Set<string>();
    for (let next = data.pagination?.next_cursor; next !== undefined; next = data.pagination?.next_cursor) {
        // A page may be empty and not be the last one: files hidden from this
        // member are left out after the page was cut. Only the cursor tells.
        for (const f of data.files ?? []) files.set(f.id, f);
        if (next === null) return [...files.values()];
        if (cursors.has(next) || cursors.size >= MAX_PAGES) return null;
        cursors.add(next);
        data = await read({ cursor: next });
    }

    // No cursor in the last answer, so whatever was asked for, it is page 1.
    files.clear();
    for (let page = 1; page <= MAX_PAGES; page++) {
        if (page > 1) data = await read({ page: String(page) });
        const rows = data.files ?? [];
        const known = files.size;
        for (const f of rows) files.set(f.id, f);
        const total = data.pagination?.total_pages;
        // A server that does not count its pages: a short one is the last.
        if (typeof total === "number" ? page >= total : rows.length < PAGE_SIZE) return [...files.values()];
        if (rows.length > 0 && files.size === known) return null;
    }
    return null;
}

/** What was read so far of the files directly in one folder. */
interface FolderFiles {
    read: ReadPage;
    first: FilePage;
    /** All of them, once the folder was read to its end. */
    all: FileRow[] | null;
    /** The files with a name that was searched for, by that name. */
    found: Map<string, FileRow[]>;
    /** Pages that were read to search. */
    searched: number;
}

/**
 * The longest part of a name that the server's search cannot miss. It ignores
 * case, and for a letter that has another case or spelling outside a to z it
 * may do that in another way than we expect. The dotless "ı" is one of them,
 * because its capital is a plain I.
 */
function certainPart(name: string): string {
    const composed = name.normalize("NFC") === name;
    let longest = "";
    let run = "";
    for (const c of name) {
        const certain = c <= "~" ? c >= " " : composed && c.toLowerCase() === c && !/[A-Z]/.test(c.toUpperCase());
        run = certain ? run + c : "";
        if (run.trim().length > longest.length) longest = run.trim();
    }
    return longest;
}

/**
 * Every file with this name in a folder of many pages, or null when only the
 * whole folder can tell. `wanted` is how many names the command looks up in it.
 *
 * The server's `q` keeps the files whose name contains it. Files that share a
 * name are all kept or all left out, so one hit shows that we have all of them.
 * That there is no such file only shows for a part the search cannot miss.
 */
async function searchFolder(folder: FolderFiles, name: string, wanted: number): Promise<FileRow[] | null> {
    const known = folder.found.get(name);
    if (known) return known;
    const rest = (folder.first.pagination?.total_pages ?? 1) - 1;
    const certain = certainPart(name);
    for (const q of new Set([name.trim(), certain])) {
        // Reading the rest of the folder answers for every name. A search must
        // take less than that, with one page kept for each name still to come.
        const most = rest - folder.searched - Math.max(0, wanted - folder.found.size - 1);
        if (!q || most < 2) return null;
        const read: ReadPage = at => {
            folder.searched++;
            return folder.read({ ...at, q });
        };
        let files: FileRow[] | null = null;
        try {
            const first = await read({ cursor: "" });
            // As many pages as the folder: `q` is in every name, or was ignored.
            if ((first.pagination?.total_pages ?? Infinity) <= most) files = await readToEnd(read, first);
        } catch (err) {
            // A filter in front of the server can refuse a request for the name in it.
            if (!(err instanceof ApiError || (err instanceof AuthError && err.status === 403))) throw err;
        }
        if (!files) return null;
        const hits = files.filter(f => f.name === name);
        if (hits.length > 0 || q === certain) {
            folder.found.set(name, hits);
            return hits;
        }
    }
    return null;
}

export class Resolver {
    private treeCache = new Map<string, FolderIndex>();
    private folders = new Map<string, FolderFiles>();
    /** How many names a command looks up in one folder, by workspace and path. */
    private wanted = new Map<string, number>();

    constructor(private client: DosyaClient) {}

    /** Fetch (and cache for this invocation) the folder tree for a workspace. */
    async tree(workspaceId: string): Promise<FolderIndex> {
        const cached = this.treeCache.get(workspaceId);
        if (cached) return cached;
        const data = await this.client.get<{ ok: boolean; folders: FolderNode[] }>(
            `/api/folders/tree?workspace_id=${encodeURIComponent(workspaceId)}`,
        );
        const idx = buildFolderIndex(data.folders ?? []);
        this.treeCache.set(workspaceId, idx);
        return idx;
    }

    /** What we have of the files directly in a folder (null = the workspace root): at least one page. */
    private async listing(workspaceId: string, folderId: string | null): Promise<FolderFiles> {
        const key = `${workspaceId}:${folderId ?? ""}`;
        const cached = this.folders.get(key);
        if (cached) return cached;
        const read: ReadPage = at => {
            const params = new URLSearchParams({ workspace_id: workspaceId, per_page: String(PAGE_SIZE), sort: "name", dir: "asc", ...at });
            if (folderId) params.set("folder_id", folderId);
            return this.client.get<FilePage>(`/api/files?${params}`);
        };
        const folder: FolderFiles = { read, first: await read({ cursor: "" }), all: null, found: new Map(), searched: 0 };
        this.folders.set(key, folder);
        return folder;
    }

    /**
     * Every file directly in a folder, read once however many targets are in
     * it. Only the whole list can show that a name is there once, or not at
     * all, so a list with an unknown rest is an error.
     */
    private async filesIn(workspaceId: string, folderId: string | null): Promise<FileRow[]> {
        const folder = await this.listing(workspaceId, folderId);
        folder.all ??= await readToEnd(folder.read, folder.first);
        if (!folder.all) {
            throw new ResolveError("We could not read the whole list of files in that folder, so nothing was done. Try again, or use an id.");
        }
        return folder.all;
    }

    /** Every file directly in a folder that has this name. */
    private async filesNamed(workspaceId: string, folderId: string | null, name: string, wanted: number): Promise<FileRow[]> {
        const folder = await this.listing(workspaceId, folderId);
        const found = folder.all ? null : await searchFolder(folder, name, wanted);
        return found ?? (await this.filesIn(workspaceId, folderId)).filter(f => f.name === name);
    }

    /** The folder with this name at the top of a workspace, or null when there is none. */
    async folderAtTop(workspaceId: string, name: string): Promise<Resolved | null> {
        const idx = await this.tree(workspaceId);
        return idx.pathToIds.has(name) ? { type: "folder", id: folderAt(idx, name, workspaceId), workspaceId, name } : null;
    }

    async resolve(ref: string, opts: ResolveOptions): Promise<Resolved> {
        const parsed = parseRef(ref, opts);

        // A raw id is globally unique and addressable on its own - no workspace
        // needed (this keeps `dosya download file_…` working with no default set).
        if (parsed.rawId) {
            return {
                type: parsed.rawId.type,
                id: parsed.rawId.id,
                workspaceId: parsed.workspaceId ?? "",
                name: parsed.rawId.id,
            };
        }

        const workspaceId = parsed.workspaceId;
        if (!workspaceId) {
            throw new ResolveError(
                `No workspace for "${ref}". Use ws_id:path, --workspace <id>, or set a default workspace.`,
            );
        }

        if (parsed.segments.length === 0) {
            return { type: "folder", id: "", workspaceId, name: "/" };
        }

        const idx = await this.tree(workspaceId);
        const leafName = parsed.segments[parsed.segments.length - 1];
        const parentPath = parsed.segments.slice(0, -1).join("/");
        const fullPath = parsed.segments.join("/");

        // Folder was explicitly requested (tree root, mkdir parent, …). When
        // the folder above it is missing too, that is the one to name.
        if (opts.expect === "folder") {
            const parentExists = !parentPath || idx.pathToIds.has(parentPath);
            const id = folderAt(idx, parentExists ? fullPath : parentPath, workspaceId);
            return { type: "folder", id, workspaceId, name: leafName };
        }

        const parentId = parentPath ? folderAt(idx, parentPath, workspaceId) : null;
        const wanted = this.wanted.get(`${workspaceId}:${parentPath}`) ?? 1;
        const files = (await this.filesNamed(workspaceId, parentId, leafName, wanted)).map(f => f.id);
        const folders = files.length === 0 || opts.eitherKind ? idx.pathToIds.get(fullPath) ?? [] : [];
        if (files.length + folders.length > 1) throw ambiguous(fullPath, files, folders);
        if (files.length === 1) return { type: "file", id: files[0], workspaceId, name: leafName };
        if (folders.length === 1) return { type: "folder", id: folders[0], workspaceId, name: leafName };

        throw new ResolveError(`No such file or folder: "${fullPath}" in workspace ${workspaceId}.`);
    }

    /**
     * Expand a single reference, applying a leaf glob (`*`/`?`) if present.
     * A non-glob reference returns exactly one result; a glob returns every
     * matching file and folder in the parent, or the one with exactly that
     * name, and errors if nothing matches.
     */
    async expand(ref: string, opts: ResolveOptions): Promise<Resolved[]> {
        const parsed = parseRef(ref, opts);
        const leaf = parsed.segments[parsed.segments.length - 1] ?? "";
        if (parsed.rawId || !hasGlob(leaf)) {
            return [await this.resolve(ref, opts)];
        }

        const workspaceId = parsed.workspaceId;
        if (!workspaceId) {
            throw new ResolveError(`No workspace for "${ref}". Use ws_id:path, --workspace <id>, or set a default workspace.`);
        }

        const idx = await this.tree(workspaceId);
        const parentPath = parsed.segments.slice(0, -1).join("/");
        const parentId = parentPath ? folderAt(idx, parentPath, workspaceId) : null;

        const re = globToRegExp(leaf);
        const results: Resolved[] = [];

        // Matching subfolders directly under the parent.
        if (opts.expect !== "file") {
            for (const node of idx.byId.values()) {
                if ((node.parent_id ?? null) === parentId && re.test(node.name)) {
                    results.push({ type: "folder", id: node.id, workspaceId, name: node.name });
                }
            }
        }

        // Matching files in the parent folder.
        if (opts.expect !== "folder") {
            for (const f of await this.filesIn(workspaceId, parentId)) {
                if (re.test(f.name)) results.push({ type: "file", id: f.id, workspaceId, name: f.name });
            }
        }

        if (results.length === 0) {
            throw new ResolveError(`No files or folders match "${ref}".`);
        }
        // A file can really be called "a*". Its own name means that one, not
        // all the others it matches as well.
        if (results.some(r => r.name === leaf)) return [await this.resolve(ref, opts)];
        return results;
    }

    /**
     * Resolve several references to targets that are each there once. An id, a
     * path and a glob can all name one file, and commands that act per target
     * would then act on it twice. `repeats` is how many were left out for that.
     */
    async resolveDistinct(refs: string[], opts: ResolveOptions): Promise<{ targets: Resolved[]; repeats: number }> {
        for (const ref of new Set(refs)) {
            const { workspaceId, segments, rawId } = parseRef(ref, opts);
            if (rawId || segments.length === 0) continue;
            const folder = `${workspaceId}:${segments.slice(0, -1).join("/")}`;
            // A glob needs the whole list, which then has every name in it.
            const names = hasGlob(segments[segments.length - 1]) ? Infinity : 1;
            this.wanted.set(folder, (this.wanted.get(folder) ?? 0) + names);
        }
        const byKey = new Map<string, Resolved>();
        let named = 0;
        for (const ref of refs) {
            for (const t of await this.expand(ref, opts)) {
                named++;
                // A workspace root has no id of its own.
                const key = `${t.type}:${t.id || t.workspaceId}`;
                const known = byKey.get(key);
                // A bare id carries the default workspace, or none. The same
                // target found by its path knows the one it really is in.
                if (!known || (known.name === known.id && t.name !== t.id)) byKey.set(key, t);
            }
        }
        return { targets: [...byKey.values()], repeats: named - byKey.size };
    }

    async resolveMany(refs: string[], opts: ResolveOptions): Promise<Resolved[]> {
        return (await this.resolveDistinct(refs, opts)).targets;
    }
}

/**
 * The workspace an item really is in.
 *
 * A path names it. A bare id does not: its `workspaceId` is only the one in
 * use (-w or the default), so the server is asked.
 */
export async function workspaceOf(client: DosyaClient, item: Resolved): Promise<string> {
    if (item.id === "" || (item.workspaceId && item.name !== item.id)) return item.workspaceId;
    const id = encodeURIComponent(item.id);
    if (item.type === "file") return (await client.get<{ file: { workspace_id: string } }>(`/api/files/${id}`)).file.workspace_id;
    return (await client.get<{ folder: { workspace_id: string } }>(`/api/folders/${id}`)).folder.workspace_id;
}

/**
 * A folder that is about to be read as a whole, with its workspace. A bare id
 * goes to the server unchecked, and the listing of a folder that is not there
 * is an empty one: a mistyped id read as "nothing in it".
 */
export async function existingFolder(client: DosyaClient, item: Resolved): Promise<Resolved> {
    if (item.id === "" || item.name !== item.id) return item;
    let folder: { workspace_id: string; name: string; is_deleted?: number | boolean };
    try {
        ({ folder } = await client.get<{ folder: typeof folder }>(`/api/folders/${encodeURIComponent(item.id)}`));
    } catch (err) {
        if (err instanceof ApiError && err.status === 404) throw new ResolveError(`Folder not found: ${item.id}`);
        throw err;
    }
    if (folder.is_deleted) throw new ResolveError(`The folder "${folder.name}" is in the trash. Restore it on dosya first.`);
    return { ...item, workspaceId: folder.workspace_id };
}

/** Refuse the root of a workspace, which has no id, where one file or folder is meant. */
export function refuseRoot(item: Resolved): void {
    if (item.id === "") throw new ResolveError(`This is the whole workspace ${item.workspaceId}. Name the files or folders in it.`);
}

/**
 * Refuse to move or copy an item to the root of a workspace it is not in.
 *
 * The API finds the workspace from the item and reads "no folder" as the root
 * of that one, so the request would take the item to the top of its own
 * workspace and answer that it worked.
 */
export async function assertSameWorkspace(client: DosyaClient, item: Resolved, root: Resolved, doing: "Moving" | "Copying"): Promise<void> {
    refuseRoot(item);
    const from = await workspaceOf(client, item);
    if (from === root.workspaceId) return;
    throw new ResolveError(`This ${item.type} is in another workspace (${from}). ${doing} between workspaces isn't supported yet: download it and upload it to ${root.workspaceId} instead.`);
}
