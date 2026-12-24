/**
 * Serve the in-memory fake sync API over HTTP, so the real CLI can talk to it
 * from its own process, with its own argument parsing, output and exit code.
 */
import type { FakeSyncApi } from "./fake-sync-api";

export interface ServedFakeSyncApi {
    url: string;
    /** Every request so far, as "GET /api/sync/snapshot". */
    requests: string[];
    stop: () => void;
}

/**
 * `api` must be installed (see FakeSyncApi.install). `onRequest` sees each
 * request before it is answered; a Response it returns is sent instead.
 */
export function serveFakeSyncApi(
    api: FakeSyncApi,
    onRequest?: (path: string, method: string) => Response | void | Promise<Response | void>,
): ServedFakeSyncApi {
    const answer = globalThis.fetch;
    const requests: string[] = [];
    let origin = "";
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req: Request): Promise<Response> {
            const { pathname, search } = new URL(req.url);
            requests.push(`${req.method} ${pathname}`);
            const instead = await onRequest?.(pathname, req.method);
            if (instead) return instead;
            const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
            const res = await answer(new Request(api.base + pathname + search, { method: req.method, headers: req.headers, body }));
            if (!(res.headers.get("content-type") ?? "").includes("json")) return new Response(await res.arrayBuffer(), { status: res.status });
            // Transfer URLs in the answers must lead back here.
            const text = (await res.text()).replaceAll(api.base, origin);
            return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
        },
    });
    origin = `http://127.0.0.1:${server.port}`;
    return { url: origin, requests, stop: () => { server.stop(true); } };
}
