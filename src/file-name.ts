import { basename } from "path";

/** The longest name of one file. Linux counts bytes, macOS and Windows count UTF-16 units. */
const MAX_NAME = 255;
const lengthOf = (name: string, platform: NodeJS.Platform): number =>
    platform === "darwin" || platform === "win32" ? name.length : Buffer.byteLength(name);

/** The longest start of `text` that takes up at most `max`, cut between characters as a person sees them. */
function startOf(text: string, max: number, platform: NodeJS.Platform): string {
    let start = "";
    let used = 0;
    for (const { segment } of new Intl.Segmenter().segment(text)) {
        used += lengthOf(segment, platform);
        if (used > max) break;
        start += segment;
    }
    return start;
}

/**
 * `path` with something added to its name, for a file of ours next to it. A
 * name that has room for that is only added to. A longer one is cut, and gets
 * a few characters made from the whole name, so that two long names that
 * start the same do not meet.
 */
export function nameWithEnding(path: string, ending: string, platform: NodeJS.Platform = process.platform): string {
    const name = basename(path);
    if (lengthOf(name + ending, platform) <= MAX_NAME) return path + ending;
    const rest = `~${new Bun.CryptoHasher("sha256").update(name).digest("hex").slice(0, 8)}${ending}`;
    return path.slice(0, path.length - name.length) + startOf(name, MAX_NAME - rest.length, platform) + rest;
}

/** `name` with `tag` before its ending ("a.txt" -> "a (tag).txt"), cut before the tag where the whole would be too long for a disk. */
export function nameWithTag(name: string, tag: string, platform: NodeJS.Platform = process.platform): string {
    const dot = name.lastIndexOf(".");
    let stem = dot > 0 ? name.slice(0, dot) : name;
    let ending = dot > 0 ? name.slice(dot) : "";
    const whole = `${stem} (${tag})${ending}`;
    if (lengthOf(whole, platform) <= MAX_NAME) return whole;
    // What follows the last dot of a sentence is no file type.
    if (lengthOf(ending, platform) > 32) [stem, ending] = [name, ""];
    const rest = ` (${tag})${ending}`;
    return startOf(stem, MAX_NAME - lengthOf(rest, platform), platform).trimEnd() + rest;
}
