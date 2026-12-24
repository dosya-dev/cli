/** Files that were edited here in a pair that only downloads. Nothing is lost and nothing is sent. */
export interface LocalEdits {
    /** Local paths, sorted. */
    paths: string[];
    /** The pair keeps both versions when the file changes on dosya as well. */
    keepBoth: boolean;
}

/** What to tell the person about them, or null. */
export function describeLocalEdits({ paths, keepBoth }: LocalEdits): string | null {
    if (paths.length === 0) return null;
    const one = paths.length === 1;
    const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5} more)` : "");
    return `${paths.length} file${one ? "" : "s"} changed on this computer and differ${one ? "s" : ""} from dosya: ${shown}. `
        + `This pair only downloads, so ${one ? "it is" : "they are"} not uploaded. `
        + (keepBoth
            ? "When such a file changes on dosya too, yours is kept next to it as a conflicted copy."
            : "When such a file changes on dosya too, dosya's version replaces it. To keep yours, copy it out of this folder or use a pair with --conflict keep-both.");
}
