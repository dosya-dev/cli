import { sourceFile } from "./pinned-source";

/**
 * SHA-256 of a local file, streamed so a multi-gigabyte file never sits in
 * memory. Lowercase hex, the format the server stores in files.content_hash.
 */
export async function sha256File(path: string): Promise<string> {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of sourceFile(path).stream()) hasher.update(chunk);
    return hasher.digest("hex");
}
