/**
 * The upload side of the dosya API over real HTTP, as far as a client can tell:
 * the one-request door (PUT /api/upload/file), the two-step way (init, then one
 * PUT or the parts of its session) and the batch door, with one store of files
 * behind them. A test can script single answers of the one-request door, drop a
 * connection and look at everything that was asked.
 */
import { createHash } from "crypto";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";

export interface Asked {
    method: string;
    path: string;
    query: Record<string, string>;
    headers: Record<string, string | undefined>;
    body: Buffer;
}

export interface Answer {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
    /** Leaves out the header by which the one-request door marks its answers. */
    unmarked?: boolean;
}

/**
 * One scripted answer of the one-request door. `ordinary()` does what the door
 * does with any request (check, store, remember the key); "drop" closes the
 * connection without an answer.
 */
export type Step = (asked: Asked, ordinary: () => Answer) => Answer | "drop" | Promise<Answer | "drop">;

export interface StoredFile {
    id: string;
    name: string;
    folderId: string | null;
    versions: Buffer[];
}

interface Target { name: string; folderId: string | null; fileId: string | null }
interface Session extends Target { size: number; partSize: number; parts: Map<number, Buffer> }

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A step that answers with this and stores nothing. */
export const refuse = (status: number, body: Record<string, unknown>, headers?: Record<string, string>): Step =>
    () => ({ status, body: { ok: false, ...body }, headers });

/** The answer while an earlier try with the same key is still running. */
export const stillRunning = (retryAfter: string): Step =>
    refuse(409, { error: "An upload with this idempotency key is in progress" }, { "Retry-After": retryAfter });

/** Stores the file, then loses the answer on the way back. */
export const loseAnswer: Step = (_asked, ordinary) => { ordinary(); return "drop"; };

/** The connection breaks before the server has done anything. */
export const breakConnection: Step = () => "drop";

export class UploadApi {
    url = "";
    asked: Asked[] = [];
    files = new Map<string, StoredFile>();
    /** Answers for the next requests to the one-request door; after them it works as always. */
    steps: Step[] = [];
    /** Runs when a file's bytes have arrived, before they are stored. */
    onBytes: (() => void) | null = null;
    /** While this is set, every request ends like this: the server is away. */
    away: Answer | "drop" | null = null;
    /** An API from before the one-request door: its session route takes the request and knows no session "file". */
    older = false;
    /** With a part size, init opens sessions in parts; `parallelParts` is what it says about sending them at once. */
    partSize: number | null = null;
    parallelParts: unknown = undefined;
    /** Runs when a part has arrived; its answer waits for this, or is this. */
    onPart: ((n: number) => void | Answer | Promise<void | Answer>) | null = null;

    private server: Server | null = null;
    private keys = new Map<string, { print: string; body: unknown }>();
    private sessions = new Map<string, Session>();
    private ids = 0;

    reset(): void {
        this.asked = [];
        this.files.clear();
        this.steps = [];
        this.onBytes = null;
        this.away = null;
        this.older = false;
        this.partSize = null;
        this.parallelParts = undefined;
        this.onPart = null;
        this.keys.clear();
        this.sessions.clear();
        this.ids = 0;
    }

    /** What was asked, in order, without the question for the workspace's rules. */
    get sent(): string[] {
        return this.asked.filter(a => !a.path.endsWith("/upload-limits")).map(a => `${a.method} ${a.path}`);
    }

    /** The requests that reached the one-request door. */
    get door(): Asked[] {
        return this.asked.filter(a => a.path === "/api/upload/file");
    }

    /** Every version of every file, as "folder/name: bytes". */
    get contents(): string[] {
        return [...this.files.values()].flatMap(f => f.versions.map(v => `${f.folderId ?? ""}/${f.name}: ${v.toString()}`));
    }

    async start(): Promise<void> {
        const server = createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            try {
                for await (const c of req) chunks.push(c as Buffer);
            } catch {
                return; // the client left in the middle of the body
            }
            const url = new URL(req.url ?? "/", "http://upload.test");
            const asked: Asked = {
                method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams),
                headers: req.headers as Record<string, string | undefined>, body: Buffer.concat(chunks),
            };
            this.asked.push(asked);
            const a = await this.reply(asked);
            if (a === "drop") { req.socket.destroy(); return; }
            // One connection per request: on a kept one, Bun itself repeats a
            // request whose connection broke, and the client never hears of it.
            res.writeHead(a.status, { "Content-Type": "application/json", Connection: "close", ...a.headers });
            res.end(JSON.stringify(a.body));
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        this.server = server;
        this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    stop(): void {
        this.server?.closeAllConnections();
        this.server?.close();
    }

    /** A session the server already has, with these parts of it stored. */
    openSession(target: Target & { size: number }, partSize: number, stored: Record<number, Buffer> = {}): { id: string; resumable: Record<string, unknown> } {
        const id = `upl_ws_t_${++this.ids}`;
        this.sessions.set(id, { ...target, partSize, parts: new Map(Object.entries(stored).map(([n, b]) => [Number(n), b])) });
        const base = `/api/upload/${id}`;
        return {
            id,
            resumable: {
                part_size: partSize, total_parts: Math.max(1, Math.ceil(target.size / partSize)),
                part_upload_url: `${base}/part`, complete_url: `${base}/complete`, status_url: `${base}/status`,
            },
        };
    }

    private async reply(asked: Asked): Promise<Answer | "drop"> {
        const { method, path } = asked;
        if (this.away) return this.away;
        if (path.endsWith("/upload-limits")) return { status: 200, body: { ok: true } };
        if (path === "/api/folders") return { status: 201, body: { ok: true, folder: { id: `fld_${++this.ids}` } } };

        if (path === "/api/upload/file" && !this.older) {
            const step = this.steps.shift();
            const a = await (step ? step(asked, () => this.oneRequest(asked)) : this.oneRequest(asked));
            return a === "drop" || a.unmarked ? a : { ...a, headers: { "X-Dosya-Upload": "one-shot", ...a.headers } };
        }

        if (path === "/api/upload/init") {
            const b = JSON.parse(asked.body.toString()) as { file_name: string; file_size: number; folder_id: string | null; file_id?: string };
            const { id, resumable } = this.openSession({ name: b.file_name, folderId: b.folder_id, fileId: b.file_id ?? null, size: b.file_size }, this.partSize ?? b.file_size);
            const plan = this.partSize === null ? null : { ...resumable, ...(this.parallelParts === undefined ? {} : { parallel_parts: this.parallelParts }) };
            return { status: 200, body: { ok: true, session_id: id, upload_url: `/api/upload/${id}`, file_name: b.file_name, file_size: b.file_size, resumable: plan } };
        }

        if (path === "/api/upload/batch") {
            const form = await new Response(asked.body as unknown as BodyInit, { headers: { "Content-Type": asked.headers["content-type"]! } }).formData();
            const { files } = JSON.parse(form.get("manifest") as string) as { files: { field: string; name: string; folder_id: string | null }[] };
            const results = [];
            for (const f of files) {
                const bytes = Buffer.from(await (form.get(f.field) as Blob).arrayBuffer());
                const stored = this.store({ name: f.name, folderId: f.folder_id, fileId: null }, bytes);
                results.push({ field: f.field, ok: true, fileId: stored.id, name: f.name, version: stored.version });
            }
            return { status: 200, body: { ok: true, results } };
        }

        const [, id, rest] = /^\/api\/upload\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
        const session = id ? this.sessions.get(id) : undefined;
        if (method === "DELETE" && id) { this.sessions.delete(id); return { status: 200, body: { ok: true } }; }
        if (!session) return { status: 404, body: { ok: false, error: "Upload session not found" } };

        if (method === "GET" && rest === "status") {
            const uploaded = [...session.parts.keys()].sort((a, b) => a - b);
            return { status: 200, body: {
                ok: true, session_id: id, status: "pending", size_bytes: session.size, part_size: session.partSize,
                total_parts: Math.max(1, Math.ceil(session.size / session.partSize)),
                bytes_uploaded: [...session.parts.values()].reduce((n, b) => n + b.length, 0), uploaded_parts: uploaded, has_multipart: uploaded.length > 0,
            } };
        }
        if (method === "PUT" && rest?.startsWith("part/")) {
            const n = Number(rest.slice("part/".length));
            const instead = await this.onPart?.(n);
            if (instead) return instead;
            session.parts.set(n, asked.body);
            return { status: 200, body: { ok: true, part_number: n, etag: "opaque" } };
        }
        if (method === "PUT" && rest === undefined) {
            this.onBytes?.();
            return { status: 200, body: { ok: true, file: this.store(session, asked.body) } };
        }
        if (method === "POST" && rest === "complete") {
            const whole = Buffer.concat([...session.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
            if (whole.length !== session.size) return { status: 409, body: { ok: false, error: "Parts are missing" } };
            if (asked.headers["x-dosya-sha256"] !== sha(whole)) return { status: 400, body: { ok: false, error: "hash_mismatch" } };
            return { status: 200, body: { ok: true, file: this.store(session, whole) } };
        }
        return { status: 404, body: { ok: false, error: "Not found" } };
    }

    /** One file per key: a repeat is answered with the file the first try stored. */
    private oneRequest({ query, headers, body }: Asked): Answer {
        const length = headers["content-length"];
        if (length === undefined) return { status: 411, body: { ok: false, error: "Content-Length is required" } };
        const key = headers["x-dosya-idempotency-key"];
        const print = JSON.stringify([query.workspace_id, query.folder_id, query.file_name, length]);
        const known = key ? this.keys.get(key) : undefined;
        if (known) {
            return known.print === print
                ? { status: 200, body: known.body, headers: { "X-Dosya-Idempotent-Replay": "true" } }
                : { status: 409, body: { ok: false, error: "This idempotency key was already used for a different file. Send a new key.", code: "idempotency_key_reused" } };
        }
        this.onBytes?.();
        const declared = headers["x-dosya-sha256"];
        if (declared && declared !== sha(body)) return { status: 400, body: { ok: false, error: "hash_mismatch" } };
        const stored = { ok: true, file: this.store({ name: query.file_name, folderId: query.folder_id ?? null, fileId: query.file_id ?? null }, body) };
        if (key) this.keys.set(key, { print, body: stored });
        return { status: 201, body: stored };
    }

    /** A new version of the named file, or of the one that already has this name in this folder. */
    private store(target: Target, bytes: Buffer) {
        let file = target.fileId
            ? this.files.get(target.fileId)
            : [...this.files.values()].find(f => f.folderId === target.folderId && f.name === target.name);
        if (!file) {
            file = { id: target.fileId ?? `file_${++this.ids}`, name: target.name, folderId: target.folderId, versions: [] };
            this.files.set(file.id, file);
        }
        file.versions.push(bytes);
        return {
            id: file.id, name: file.name, size_bytes: bytes.length, version: file.versions.length,
            created_at: 1_700_000_000 + file.versions.length, content_hash: sha(bytes),
        };
    }
}
