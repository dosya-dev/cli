/**
 * How many bytes an answer says its body has, or null when it does not say.
 *
 * A compressed answer names the length on the wire, and what we read is
 * already unpacked, so that says nothing about the file.
 */
export function announcedLength(res: Response): number | null {
    const encoding = res.headers.get("content-encoding");
    if (encoding && encoding !== "identity") return null;
    const length = res.headers.get("content-length");
    return length && /^\d+$/.test(length) ? Number(length) : null;
}

/** The part of the file an answer to a range brings, and the size of the whole file (`bytes 0-9/100`). */
export function rangeOf(res: Response): { start: number; end: number; total: number } | null {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
    return range && { start: Number(range[1]), end: Number(range[2]), total: Number(range[3]) };
}

/**
 * The size a download must have: the recorded one, with one exception. Files
 * uploaded in parts long ago can have a recorded size that is too high (a part
 * that was sent twice was counted twice). The storage marks such a file by its
 * ETag ("...-7"), and there its own, smaller size is the right one.
 *
 * Any other difference is a wrong or a short answer, and stays refused.
 */
export function trueSize(recorded: number, res: Response): number {
    const stored = rangeOf(res)?.total ?? announcedLength(res);
    const inParts = /-\d+"?$/.test(res.headers.get("etag") ?? "");
    return stored !== null && inParts && stored < recorded ? stored : recorded;
}
