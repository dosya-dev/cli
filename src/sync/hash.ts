import { createReadStream } from "fs";
import { createHash } from "crypto";

/**
 * SHA-256 of a local file as lowercase hex, the format the server's
 * files.content_hash uses. Streamed, so a large file is never held in memory.
 */
export async function sha256File(path: string): Promise<string> {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
    return h.digest("hex");
}
