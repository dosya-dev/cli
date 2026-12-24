/**
 * In-memory fake of the dosya sync API - enough of it to drive the real CLI
 * sync engine (whole-file path) end-to-end with no network or credentials.
 *
 * Implements: workspace region, snapshot, manifest→R2 PUT→commit, download-
 * manifest→R2 GET, folder create (idempotent), file move/rename/delete/
 * batch-delete, and upload/init→PUT or upload/file for new versions. State is inspectable so a
 * test can assert the resulting remote tree.
 *
 * Like the real server it keeps one file per name in a folder: the manifest
 * skips a file that is there with the same size, the commit refuses a name
 * that is taken, and a single upload under a taken name becomes a new version
 * of the file that has it.
 */

interface FakeFile {
    id: string;
    name: string;
    folder_id: string | null;
    size_bytes: number;
    mime_type: string;
    extension: string | null;
    updated_at: number;
    current_version: number;
}
interface FakeFolder { id: string; name: string; parent_id: string | null }

export interface FakeSyncApiOptions {
    /** Send each file's SHA-256 with a listing that asks for it, as the real server does once it has hashed a file. */
    hashes?: boolean;
    /** Files the server is still hashing: listed without a checksum, and with a note that it is on its way. */
    stillHashing?: Set<string>;
    /** An older server: it does not say when it stored an upload. */
    withoutUploadTimes?: boolean;
}

export interface FakeSyncApi {
    base: string;
    /** Install as globalThis.fetch (in-memory; avoids same-process HTTP deadlocks). */
    install: () => void;
    /** Restore the real fetch. */
    stop: () => void;
    files: Map<string, FakeFile>;
    folders: Map<string, FakeFolder>;
    objects: Map<string, Uint8Array>;   // fileId -> bytes
    /** Ids of folders that are locked: left out of the listing with all they hold, and named in it. */
    locked: Set<string>;
    /** Runs before each request is handled, e.g. to save a file on dosya meanwhile. What it returns is the answer. */
    onRequest: ((method: string, path: string) => Response | void) | null;
    /** Per-endpoint request counters (e.g. how many snapshot fetches a cycle made). */
    counts: { snapshot: number };
    /** Reconstruct remote relPaths (root-relative) for every file. */
    paths: () => Map<string, string>;   // relPath -> fileId
    /** Test helper: put a file directly into the remote (simulates a web upload). */
    addRemoteFile: (relPath: string, bytes: string) => string;
    /** Test helper: change an existing remote file's content (bumps updated_at + version). */
    updateRemoteFile: (fileId: string, bytes: string) => void;
    /**
     * Test helper: the file is replaced under the same name and gets a new id,
     * as when it is deleted and uploaded again, or saved over a mounted drive.
     */
    replaceRemoteFile: (relPath: string, bytes: string) => string;
    addRemoteFolderPath: (relPath: string) => string;
    /** Test helper: rename/move a remote file to a new relPath (bumps updated_at only, as the server does). */
    moveRemoteFile: (fileId: string, relPath: string) => void;
}

export function startFakeSyncApi(options: FakeSyncApiOptions = {}): FakeSyncApi {
    const files = new Map<string, FakeFile>();
    const folders = new Map<string, FakeFolder>();
    const objects = new Map<string, Uint8Array>();
    const locked = new Set<string>();
    const underLock = (fid: string | null): boolean => fid !== null && (locked.has(fid) || underLock(folders.get(fid)?.parent_id ?? null));
    // The size each presigned PUT was issued for. The real server signs it
    // into the URL as Content-Length (apps/api src/lib/r2-presign.ts), so R2
    // 403s a PUT whose Content-Length differs or is missing - modelled here so
    // the CLI's upload path is proven to send exactly the declared length.
    const declaredSize = new Map<string, number>();
    const sessions = new Map<string, { file_id: string | null; name: string; folder_id: string | null; content_type: string; ext: string | null; expected: number | null }>();
    const chunks = new Map<string, Uint8Array>();
    let clock = 1000;
    let seq = 0;
    const id = (p: string) => `${p}${++seq}`;
    const counts = { snapshot: 0 };

    function folderPath(fid: string | null): string {
        if (!fid) return "";
        const f = folders.get(fid);
        if (!f) return "";
        const parent = folderPath(f.parent_id);
        return parent ? `${parent}/${f.name}` : f.name;
    }
    function relOf(f: FakeFile): string {
        const p = folderPath(f.folder_id);
        return p ? `${p}/${f.name}` : f.name;
    }
    function paths(): Map<string, string> {
        const m = new Map<string, string>();
        for (const f of files.values()) m.set(relOf(f), f.id);
        return m;
    }
    function findFolder(parentId: string | null, name: string): FakeFolder | undefined {
        for (const f of folders.values()) if ((f.parent_id ?? null) === (parentId ?? null) && f.name === name) return f;
        return undefined;
    }
    function ensureFolderPath(relPath: string): string {
        let parent: string | null = null;
        for (const seg of relPath.split("/")) {
            let f = findFolder(parent, seg);
            if (!f) { f = { id: id("fld_"), name: seg, parent_id: parent }; folders.set(f.id, f); }
            parent = f.id;
        }
        return parent as string;
    }

    /** The file that has this name in this folder now. */
    function holderOf(folderId: string | null, name: string): FakeFile | undefined {
        for (const f of files.values()) if ((f.folder_id ?? null) === (folderId ?? null) && f.name === name) return f;
        return undefined;
    }
    const sha256 = (fileId: string) => new Bun.CryptoHasher("sha256").update(objects.get(fileId) ?? new Uint8Array()).digest("hex");

    const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    /** The answer to an upload that names a version the file is not at any more. */
    const conflict = (f: FakeFile) => json({ ok: false, error: "version_conflict", current_version: f.current_version }, 409);

    const base = "https://fake.local";

    async function handle(req: Request): Promise<Response> {
        {
            const url = new URL(req.url);
            const path = url.pathname;
            const method = req.method;
            if (process.env.FAKE_DEBUG) console.error(`[fake] ${method} ${path}`);
            const instead = api.onRequest?.(method, path);
            if (instead) return instead;

            // ── R2 stand-ins ──
            // A PUT to /r2fail always 500s - lets a test assert that one bad file
            // is reported but doesn't abort the rest of the batch.
            if (method === "PUT" && path === "/r2fail") {
                return new Response("boom", { status: 500 });
            }
            if (method === "PUT" && path.startsWith("/r2put/")) {
                const key = path.slice("/r2put/".length);
                const body = new Uint8Array(await req.arrayBuffer());
                // This fake is installed as globalThis.fetch, so no transport
                // ever adds a Content-Length header here. The real transport
                // (Bun's fetch) derives it from the buffered body - probed:
                // `content-length: <byteLength>`, including 0 - so the body's
                // length IS the Content-Length R2 checks against the signed
                // value, and an explicit header, when a caller sets one, must
                // agree with both.
                const declared = declaredSize.get(key);
                const explicit = req.headers.get("content-length");
                if (declared !== undefined && (body.byteLength !== declared || (explicit !== null && explicit !== String(declared)))) {
                    return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
                }
                objects.set(key, body);
                return new Response("", { status: 200 });
            }
            if (method === "GET" && path.startsWith("/r2get/")) {
                const b = objects.get(path.slice("/r2get/".length));
                return b ? new Response(b as unknown as BodyInit) : new Response("", { status: 404 });
            }

            // ── Block-wise upload ──
            if (method === "PUT" && path.startsWith("/chunkput/")) {
                chunks.set(path.slice("/chunkput/".length), new Uint8Array(await req.arrayBuffer()));
                return new Response("", { status: 200 });
            }
            if (method === "POST" && path === "/api/sync/chunks/missing") {
                const body = await req.json() as { hashes: string[] };
                return json({ ok: true, missing: body.hashes.filter(h => !chunks.has(h)) });
            }
            if (method === "POST" && path === "/api/sync/chunks/presign") {
                const body = await req.json() as { chunks: { hash: string }[] };
                return json({ ok: true, uploads: body.chunks.map(c => ({ hash: c.hash, url: `${base}/chunkput/${c.hash}` })) });
            }
            if (method === "POST" && path === "/api/sync/chunks/commit") {
                const body = await req.json() as { file_id: string; expected_version?: number; chunks: { hash: string }[] };
                const f = files.get(body.file_id);
                if (!f) return json({ ok: false, error: "File not found" }, 404);
                if (body.expected_version && body.expected_version !== f.current_version) return conflict(f);
                const parts = body.chunks.map(c => chunks.get(c.hash));
                // Like the real server: every block must be there and be what its name says.
                if (parts.some((b, i) => !b || new Bun.CryptoHasher("sha256").update(b).digest("hex") !== body.chunks[i]!.hash)) {
                    return json({ ok: false, error: "Chunk missing or damaged" }, 409);
                }
                const bytes = new Uint8Array(Buffer.concat(parts as Uint8Array[]));
                objects.set(f.id, bytes);
                f.current_version += 1; f.size_bytes = bytes.byteLength; f.updated_at = ++clock;
                return json({ ok: true, file_id: f.id, version: f.current_version, updated_at: f.updated_at });
            }

            // ── Workspace region ──
            if (method === "GET" && path.startsWith("/api/workspaces/")) {
                return json({ ok: true, workspace: { default_region: "auto" } });
            }

            // ── Snapshot ──
            if (method === "GET" && path === "/api/sync/snapshot") {
                counts.snapshot++;
                const withHashes = options.hashes === true && url.searchParams.get("hashes") === "1";
                return json({
                    ok: true,
                    files: [...files.values()].filter(f => !underLock(f.folder_id)).map(f => ({
                        id: f.id, name: f.name, size_bytes: f.size_bytes, mime_type: f.mime_type,
                        folder_id: f.folder_id, updated_at: f.updated_at, current_version: f.current_version,
                        ...(withHashes ? (options.stillHashing?.has(f.id) ? { content_hash: null, hash_pending: true } : { content_hash: sha256(f.id) }) : {}),
                    })),
                    folders: [...folders.values()].filter(f => !underLock(f.id)).map(f => ({ id: f.id, name: f.name, parent_id: f.parent_id, file_count: 0 })),
                    ...(locked.size > 0 ? { withheld_folder_ids: [...locked] } : {}),
                    nextCursor: null, hasMore: false,
                });
            }

            // ── Manifest (new-file upload, step 1) ──
            if (method === "POST" && path === "/api/sync/manifest") {
                const body = await req.json() as { files: { relPath: string; name: string; size: number; folder_id: string | null }[] };
                // Mirror the real server cap (src/pages/api/sync/manifest.ts).
                if (body.files.length > 5000) return json({ ok: false, error: "Max 5000 files per request" }, 400);
                // Already there by name and size: counted, not sent again.
                const wanted = body.files.filter(f => holderOf(f.folder_id, f.name)?.size_bytes !== f.size);
                const uploads = wanted.map(f => {
                    const fileId = id("file_");
                    // A file named "*BOOM*" gets a presigned URL that 500s on PUT,
                    // so tests can force a single-file upload failure deterministically.
                    const url = f.name.includes("BOOM") ? `${base}/r2fail` : `${base}/r2put/${fileId}`;
                    // A file named "*GROWN*" is issued for one byte less than it
                    // holds - exactly what the server issues for a file that was
                    // appended to between the scan's stat() and the PUT - so a
                    // test can show the signed Content-Length refusing it.
                    const size = f.name.includes("GROWN") ? Math.max(0, f.size - 1) : f.size;
                    declaredSize.set(fileId, size);
                    return {
                        relPath: f.relPath, fileId, r2Key: `key/${fileId}`, name: f.name,
                        url, size, folderId: f.folder_id,
                        contentType: "application/octet-stream", ext: f.name.includes(".") ? f.name.slice(f.name.lastIndexOf(".")) : null,
                    };
                });
                return json({ ok: true, uploads, skipped: body.files.length - wanted.length, refused: [], total: body.files.length });
            }

            // ── Commit ──
            if (method === "POST" && path === "/api/sync/commit") {
                const body = await req.json() as { files: { file_id: string; name: string; size: number; folder_id: string | null; content_type: string; ext: string | null }[] };
                // Mirror the real server cap (src/pages/api/sync/commit.ts).
                if (body.files.length > 5000) return json({ ok: false, error: "Max 5000 files per commit" }, 400);
                // Like the real server: one `now` per request, echoed as committed_at.
                const t = ++clock;
                const refused: { file_id: string; error: string }[] = [];
                for (const f of body.files) {
                    if (holderOf(f.folder_id, f.name)) {
                        refused.push({ file_id: f.file_id, error: "A file with this name already exists in the destination folder" });
                        continue;
                    }
                    files.set(f.file_id, {
                        id: f.file_id, name: f.name, folder_id: f.folder_id, size_bytes: f.size,
                        mime_type: f.content_type, extension: f.ext, updated_at: t, current_version: 1,
                    });
                }
                return json({ ok: true, committed: body.files.length - refused.length, refused, ...(options.withoutUploadTimes ? {} : { committed_at: t }) });
            }

            // ── Download manifest ──
            if (method === "POST" && path === "/api/sync/download-manifest") {
                const body = await req.json() as { file_ids: string[] };
                // Mirror the real server cap (src/pages/api/sync/download-manifest.ts).
                if (body.file_ids.length > 500) return json({ ok: false, error: "Max 500 files per request" }, 400);
                // A file deleted since the listing is simply not in the answer.
                const downloads = body.file_ids.flatMap(fid => {
                    const f = files.get(fid);
                    return f ? [{ fileId: fid, url: `${base}/r2get/${fid}`, name: f.name, size: f.size_bytes }] : [];
                });
                return json({ ok: true, downloads });
            }

            // ── Folder batch create (idempotent) ──
            if (method === "POST" && path === "/api/folders/batch") {
                const body = await req.json() as { folders: { name: string; parent_id: string | null }[] };
                const out = body.folders.map(entry => {
                    let f = findFolder(entry.parent_id ?? null, entry.name);
                    const created = !f;
                    if (!f) { f = { id: id("fld_"), name: entry.name, parent_id: entry.parent_id ?? null }; folders.set(f.id, f); }
                    return { name: entry.name, parent_id: entry.parent_id ?? null, id: f.id, created };
                });
                return json({ ok: true, folders: out });
            }

            // ── Folder create (idempotent, single segment) ──
            if (method === "POST" && path === "/api/folders") {
                const body = await req.json() as { name: string; parent_id: string | null };
                let f = findFolder(body.parent_id ?? null, body.name);
                if (!f) { f = { id: id("fld_"), name: body.name, parent_id: body.parent_id ?? null }; folders.set(f.id, f); }
                return json({ ok: true, folder: { id: f.id, name: f.name, parent_id: f.parent_id } }, 201);
            }

            // ── File mutations ──
            const mv = path.match(/^\/api\/files\/([^/]+)\/move$/);
            if (method === "PUT" && mv) {
                const body = await req.json() as { folder_id: string | null };
                const f = files.get(mv[1]); if (f) { f.folder_id = body.folder_id ?? null; f.updated_at = ++clock; }
                return json({ ok: true });
            }
            const rn = path.match(/^\/api\/files\/([^/]+)\/rename$/);
            if (method === "PUT" && rn) {
                const body = await req.json() as { name: string };
                const f = files.get(rn[1]); if (f) { f.name = body.name; f.updated_at = ++clock; }
                return json({ ok: true });
            }
            const del = path.match(/^\/api\/files\/([^/]+)$/);
            if (method === "DELETE" && del) { files.delete(del[1]); return json({ ok: true, permanent: false }); }
            if (method === "POST" && path === "/api/files/batch-delete") {
                const body = await req.json() as { file_ids: string[] };
                for (const fid of body.file_ids) files.delete(fid);
                return json({ ok: true, deleted: body.file_ids.length });
            }

            // ── Version upload (upload/init → PUT) ──
            if (method === "POST" && path === "/api/upload/init") {
                const body = await req.json() as { file_name: string; file_size: number; mime_type: string; folder_id: string | null; file_id?: string; expected_version?: number };
                const at = body.file_id ? files.get(body.file_id) : undefined;
                if (at && body.expected_version && body.expected_version !== at.current_version) return conflict(at);
                const sid = id("sess_");
                sessions.set(sid, { file_id: body.file_id ?? null, name: body.file_name, folder_id: body.folder_id ?? null, content_type: body.mime_type, ext: body.file_name.includes(".") ? body.file_name.slice(body.file_name.lastIndexOf(".")) : null, expected: body.expected_version ?? null });
                return json({ ok: true, session_id: sid, upload_url: `${base}/api/upload/${sid}`, resumable: null });
            }
            // A small file in one request: a session of its own, answered right below.
            if (method === "PUT" && path === "/api/upload/file") {
                const q = url.searchParams;
                const name = q.get("file_name")!;
                sessions.set("file", { file_id: q.get("file_id"), name, folder_id: q.get("folder_id"), content_type: req.headers.get("content-type")!, ext: name.includes(".") ? name.slice(name.lastIndexOf(".")) : null, expected: Number(q.get("expected_version")) || null });
            }
            const up = path.match(/^\/api\/upload\/([^/]+)$/);
            if (method === "PUT" && up) {
                const s = sessions.get(up[1]);
                if (!s) return json({ ok: false, error: "no session" }, 404);
                const bytes = new Uint8Array(await req.arrayBuffer());
                // A file or a folder that was deleted meanwhile takes nothing.
                if (s.file_id && !files.has(s.file_id)) return json({ ok: false, error: "File not found" }, 404);
                if (!s.file_id && s.folder_id && !folders.has(s.folder_id)) return json({ ok: false, error: "Destination folder not found" }, 404);
                const fid = s.file_id ?? holderOf(s.folder_id, s.name)?.id ?? id("file_");
                const existing = files.get(fid);
                if (existing && s.expected && s.expected !== existing.current_version) return conflict(existing);
                objects.set(fid, bytes);
                const t = ++clock;
                if (existing) { existing.current_version += 1; existing.size_bytes = bytes.byteLength; existing.updated_at = t; }
                else files.set(fid, { id: fid, name: s.name, folder_id: s.folder_id, size_bytes: bytes.byteLength, mime_type: s.content_type, extension: s.ext, updated_at: t, current_version: 1 });
                // created_at mirrors the real handler: it equals the row's updated_at.
                return json({ ok: true, file: { id: fid, name: s.name, size_bytes: bytes.byteLength, version: files.get(fid)!.current_version, ...(options.withoutUploadTimes ? {} : { created_at: t }) } });
            }

            return json({ ok: false, error: `unhandled ${method} ${path}` }, 404);
        }
    }

    const realFetch = globalThis.fetch;

    function addRemoteFile(relPath: string, body: string): string {
        const slash = relPath.lastIndexOf("/");
        const folderId = slash === -1 ? null : ensureFolderPath(relPath.slice(0, slash));
        const name = slash === -1 ? relPath : relPath.slice(slash + 1);
        const fid = id("file_");
        const bytes = new TextEncoder().encode(body);
        objects.set(fid, bytes);
        files.set(fid, { id: fid, name, folder_id: folderId, size_bytes: bytes.byteLength, mime_type: "text/plain", extension: name.includes(".") ? name.slice(name.lastIndexOf(".")) : null, updated_at: ++clock, current_version: 1 });
        return fid;
    }

    const api: FakeSyncApi = {
        base,
        onRequest: null,
        install() {
            globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
                handle(new Request(input as RequestInfo, init))) as typeof fetch;
        },
        stop: () => { globalThis.fetch = realFetch; },
        files, folders, objects, locked, counts, paths,
        addRemoteFile,
        replaceRemoteFile(relPath: string, body: string) {
            const old = paths().get(relPath);
            if (!old) throw new Error(`replaceRemoteFile: no such file ${relPath}`);
            files.delete(old);
            return addRemoteFile(relPath, body);
        },
        updateRemoteFile(fileId: string, body: string) {
            const f = files.get(fileId);
            if (!f) throw new Error(`updateRemoteFile: no such file ${fileId}`);
            const bytes = new TextEncoder().encode(body);
            objects.set(fileId, bytes);
            f.size_bytes = bytes.byteLength;
            f.updated_at = ++clock;
            f.current_version += 1;
        },
        addRemoteFolderPath: (relPath: string) => ensureFolderPath(relPath),
        moveRemoteFile(fileId: string, relPath: string) {
            const f = files.get(fileId);
            if (!f) throw new Error(`moveRemoteFile: no such file ${fileId}`);
            const slash = relPath.lastIndexOf("/");
            f.folder_id = slash === -1 ? null : ensureFolderPath(relPath.slice(0, slash));
            f.name = slash === -1 ? relPath : relPath.slice(slash + 1);
            f.updated_at = ++clock;
        },
    };
    return api;
}
