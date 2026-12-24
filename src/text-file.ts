import { readFileSync } from "fs";

/**
 * The text of a file a person may have edited. Windows tools put a byte order
 * mark in front, and PowerShell's `>` writes UTF-16. Taken for plain UTF-8,
 * the list of pairs did not parse and an ignore file ignored nothing.
 */
export function decodeText(bytes: Buffer): string {
    const mark = bytes.toString("latin1", 0, 2);
    return new TextDecoder(mark === "\xff\xfe" ? "utf-16le" : mark === "\xfe\xff" ? "utf-16be" : "utf-8").decode(bytes);
}

export function readText(path: string): string {
    return decodeText(readFileSync(path));
}
