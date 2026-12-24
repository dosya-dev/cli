/**
 * Signed download links for many files.
 *
 * A link works for 15 minutes from the moment it was signed, and they are
 * signed together before the first file is fetched. In a long run the later
 * ones had expired by the time it was their turn, and each of those files
 * failed with HTTP 403.
 */
import type { SyncRemote } from "./remote";

/** Older than this, a link is not used any more. */
const LINK_MAX_AGE_MS = 12 * 60_000;

type Link = Awaited<ReturnType<SyncRemote["downloadUrls"]>>[number];

export class DownloadLinks {
    private links = new Map<string, Link>();
    private signedAt = 0;
    private renewing: Promise<void> | null = null;
    /** Files whose turn has not come. */
    private readonly waiting: Set<string>;

    private constructor(private readonly remote: Pick<SyncRemote, "downloadUrls">, ids: string[], private readonly now: () => number) {
        this.waiting = new Set(ids);
    }

    static async sign(remote: Pick<SyncRemote, "downloadUrls">, ids: string[], now: () => number = Date.now): Promise<DownloadLinks> {
        const links = new DownloadLinks(remote, ids, now);
        await links.renew();
        return links;
    }

    /** What the server says about the size, when it gave a link for the file. */
    size(fileId: string): number | undefined {
        return this.links.get(fileId)?.size;
    }

    /** Start the download of a file. A link that is refused is asked for once more; a refusal of that one is the answer. */
    async open(fileId: string, signal: AbortSignal, touch: () => void = () => {}): Promise<Response> {
        if (this.now() - this.signedAt > LINK_MAX_AGE_MS) await (this.renewing ??= this.renew().finally(() => { this.renewing = null; }));
        this.waiting.delete(fileId);
        const link = this.links.get(fileId);
        if (!link) throw new Error("no download url returned");
        touch();
        const res = await fetch(link.url, { signal });
        if (res.status !== 403) return res;
        const [fresh] = await this.remote.downloadUrls([fileId]);
        if (!fresh) return res;
        await res.body?.cancel().catch(() => {});
        touch();
        return fetch(fresh.url, { signal });
    }

    private async renew(): Promise<void> {
        const at = this.now();
        for (const link of await this.remote.downloadUrls([...this.waiting])) this.links.set(link.fileId, link);
        this.signedAt = at;
    }
}
