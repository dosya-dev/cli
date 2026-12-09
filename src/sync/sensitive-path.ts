/**
 * Paths a download must not create without being told to.
 *
 * `download --recursive` writes a remote tree into a directory the user picks,
 * often an existing project or their home directory. The names in that tree are
 * chosen by whoever can add files to the workspace. The no-clobber guard stops
 * them replacing an existing file, but most of the dangerous names are NEW
 * files: `.ssh/authorized_keys`, `.vscode/tasks.json`, `.git/hooks/*`, an
 * autostart entry or a shell rc file all run code or grant access the first
 * time something reads them, and usually do not exist yet (bounty report
 * 2026-12-09).
 *
 * Matching is per path segment, case-insensitive, with trailing dots and spaces
 * dropped (Windows and FAT ignore them), so `.SSH` and `.git.` are caught too.
 * Over-matching only costs a refusal the user can lift with --allow-sensitive.
 */

/** A directory anywhere in the path makes every file under it sensitive. */
const SENSITIVE_DIRS = new Set([
    ".git",
    ".ssh",
    ".gnupg",
    ".vscode",
    ".idea",
    ".husky",
    ".aws",
    ".kube",
    ".docker",
]);

/** A file with one of these names is sensitive wherever it lands. */
const SENSITIVE_FILES = new Set([
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".zlogout",
    ".cshrc",
    ".tcshrc",
    ".envrc",
    ".npmrc",
    ".gitconfig",
    ".gitmodules",
]);

/** Consecutive segment runs that are autostart locations. */
const SENSITIVE_RUNS: ReadonlyArray<readonly string[]> = [
    [".config", "autostart"],
    ["library", "launchagents"],
    ["start menu", "programs", "startup"],
];

function normalizeSegment(seg: string): string {
    return seg.normalize("NFC").toLowerCase().replace(/[. ]+$/, "").replace(/:.*$/, "");
}

/**
 * Why `relPath` (forward-slash separated, relative to the download root) is a
 * sensitive destination, or null when it is not.
 */
export function sensitiveDownloadPathReason(relPath: string): string | null {
    const segs = relPath.split(/[\\/]+/).filter(s => s.length > 0).map(normalizeSegment);
    if (segs.length === 0) return null;

    for (const seg of segs.slice(0, -1)) {
        // A trailing-dot strip turns ".git." into ".git" but also "." into "";
        // only real names are matched.
        if (seg && SENSITIVE_DIRS.has(seg)) return `it is inside ${seg}/`;
    }
    const last = segs[segs.length - 1];
    if (SENSITIVE_DIRS.has(last)) return `it is named ${last}`;
    if (SENSITIVE_FILES.has(last)) return `${last} runs or configures code when it is read`;
    for (const run of SENSITIVE_RUNS) {
        for (let i = 0; i + run.length <= segs.length - 1; i++) {
            if (run.every((r, j) => segs[i + j] === r)) return `it is inside an autostart folder (${run.join("/")})`;
        }
    }
    return null;
}
