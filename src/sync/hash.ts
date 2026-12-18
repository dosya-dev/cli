import { createReadStream } from "fs";
import { createHash } from "crypto";
import { isPinned, sourceFile } from "../pinned-source";

/**
 * SHA-256 of a local file as lowercase hex, the format the server's
 * files.content_hash uses. Streamed, so a large file is never held in memory.
 */
export async function sha256File(path: string): Promise<string> {
    const h = createHash("sha256");
    // A path the sync engine pinned is read through its checked descriptor
    // (../pinned-source.ts); anything else streams from the path as before.
    if (isPinned(path)) {
        for await (const chunk of sourceFile(path).stream()) h.update(chunk);
        return h.digest("hex");
    }
    for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
    return h.digest("hex");
}
