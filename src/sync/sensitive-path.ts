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
 *
 * The sync engine applies the same list to every file it would write from the
 * server (bounty report 2026-12-12); see ./sensitive-sync.ts.
 */

/**
 * A directory anywhere in the path makes every file under it sensitive.
 *
 * The list is by what reads the directory, not by app: whole configuration
 * homes (`.config`, `.local`, `AppData`) are listed once rather than one entry
 * per program inside them, because every shell, editor, window manager and
 * service manager keeps something there that it loads on its own (bounty
 * report 2026-12-11: `.config/git/config`, `.config/fish/`, `.config/nvim/`,
 * `.config/systemd/user/` all passed a per-app list).
 */
const SENSITIVE_DIRS = new Set([
    // Version control, keys and cloud credentials. Their config can name a
    // command to run (git hooks and core.sshCommand, aws credential_process,
    // kube exec plugins) or grants access outright (authorized_keys).
    ".git",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    // dosya's own config dir: the API key, and the sync pairs the next
    // `dosya sync run` acts on.
    ".dosya",
    // Per-user configuration and data homes (XDG, Windows). Shell, editor,
    // git, systemd user units, environment.d, autostart entries, launchers
    // (.local/share/applications) and executables on PATH (.local/bin).
    ".config",
    ".local",
    "appdata",
    // Editor, IDE and coding-agent project settings: tasks, run
    // configurations, hooks and tool servers that start when the folder is
    // opened.
    ".vscode",
    ".idea",
    ".vs",
    ".fleet",
    ".zed",
    ".cursor",
    ".claude",
    ".devcontainer",
    // Editors and shells that load every script in a directory.
    ".vim",
    ".emacs.d",
    ".tmux",
    ".oh-my-zsh",
    ".bashrc.d",
    "windowspowershell",
    // Build tools and package managers: init scripts, wrappers, plugins and
    // registries that the next build or install runs or trusts.
    ".husky",
    ".cargo",
    ".gradle",
    ".m2",
    ".mvn",
    ".bundle",
    ".pip",
    ".yarn",
]);

/** A file with one of these names is sensitive wherever it lands. */
const SENSITIVE_FILES = new Set([
    // Shell startup, logout and environment files.
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".bash_aliases",
    ".bash_completion",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".zlogout",
    ".cshrc",
    ".tcshrc",
    ".login",
    ".logout",
    ".kshrc",
    ".inputrc",
    ".pam_environment",
    ".envrc",
    ".direnvrc",
    // Graphical session startup.
    ".xinitrc",
    ".xprofile",
    ".xsession",
    ".xsessionrc",
    // Editors, terminal multiplexers, debuggers and REPLs that run their rc
    // file from the home or the working directory.
    ".vimrc",
    ".gvimrc",
    ".exrc",
    ".emacs",
    ".tmux.conf",
    ".screenrc",
    ".gdbinit",
    ".lldbinit",
    ".pdbrc",
    ".rprofile",
    ".irbrc",
    ".pryrc",
    ".psqlrc",
    ".sqliterc",
    ".my.cnf",
    // Version control, package managers and transfer tools: commands,
    // registries and credentials.
    ".gitconfig",
    ".gitmodules",
    ".git-credentials",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    ".bunfig.toml",
    // Bun's per-project config: its `preload` list runs code before every
    // `bun run` and `bun test` in the folder.
    "bunfig.toml",
    ".pypirc",
    ".pydistutils.cfg",
    ".netrc",
    "_netrc",
    ".curlrc",
    ".wgetrc",
    ".mcp.json",
    // Files that grant login or redirect mail to a program.
    ".rhosts",
    ".shosts",
    ".k5login",
    ".forward",
    // PowerShell profile (see also SENSITIVE_FILE_PATTERNS).
    "profile.ps1",
]);

/** File-name shapes that are sensitive wherever they land. */
const SENSITIVE_FILE_PATTERNS: ReadonlyArray<RegExp> = [
    // Microsoft.PowerShell_profile.ps1, Microsoft.VSCode_profile.ps1, ...
    /_profile\.ps1$/,
];

/**
 * Consecutive segment runs that are autostart or auto-loaded locations. Used
 * where the folder names are too ordinary to refuse on their own (`Library`,
 * `Startup`, `Modules`).
 */
const SENSITIVE_RUNS: ReadonlyArray<readonly string[]> = [
    [".config", "autostart"],
    ["start menu", "programs", "startup"],
    ["powershell", "modules"],
    // macOS: agents and daemons launchd starts, app configuration and
    // preferences, and plug-in folders the system loads from.
    ["library", "launchagents"],
    ["library", "launchdaemons"],
    ["library", "application support"],
    ["library", "preferences"],
    ["library", "services"],
    ["library", "scripts"],
    ["library", "quicklook"],
    ["library", "spotlight"],
    ["library", "input methods"],
];

/**
 * Zero-width, joiner and bidi-control characters that HFS+ ignores when it
 * compares names, so `.vscode\u200B` opens the real `.vscode` there (bounty
 * report 2026-12-13, ct_eV9b). The server stores file names verbatim, so they
 * are dropped before matching. Same set as the desktop's ignore-rules.ts
 * IGNORABLE_CHARS, which guards `.git` the same way.
 */
const IGNORABLE_CHARS = /[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function normalizeSegment(seg: string): string {
    // Ignorable characters first (they may hide a trailing dot or a `:`),
    // then a `:stream` suffix, then trailing dots and spaces, the order the
    // Win32 path layer drops them in (`.bashrc.::$DATA` opens `.bashrc`).
    return seg.replace(IGNORABLE_CHARS, "").normalize("NFC").toLowerCase().replace(/:.*$/s, "").replace(/[. ]+$/, "");
}

/**
 * Why `relPath` (forward-slash separated, relative to the download root) is a
 * sensitive destination, or null when it is not.
 *
 * `directory: true` judges a folder about to be created rather than a file:
 * a folder that IS one of the auto-loaded runs (`PowerShell/Modules`) counts,
 * where for a file the run must be above it (a file named `Modules` is not a
 * module). The desktop sync engine creates empty remote folders and copies
 * this module (apps/desktop/src/main/sync/sensitive-path.ts).
 */
export function sensitiveDownloadPathReason(relPath: string, opts: { directory?: boolean } = {}): string | null {
    const segs = relPath.split(/[\\/]+/).filter(s => s.length > 0).map(normalizeSegment);
    if (segs.length === 0) return null;

    for (const seg of segs.slice(0, -1)) {
        // A trailing-dot strip turns ".git." into ".git" but also "." into "";
        // only real names are matched.
        if (seg && SENSITIVE_DIRS.has(seg)) return `it is inside ${seg}/`;
    }
    const last = segs[segs.length - 1];
    if (SENSITIVE_DIRS.has(last)) return `it is named ${last}`;
    if (SENSITIVE_FILES.has(last) || SENSITIVE_FILE_PATTERNS.some(re => re.test(last))) {
        return `${last} runs or configures code when it is read`;
    }
    for (const run of SENSITIVE_RUNS) {
        for (let i = 0; i + run.length <= (opts.directory ? segs.length : segs.length - 1); i++) {
            if (run.every((r, j) => segs[i + j] === r)) return `it is inside a folder that is loaded automatically (${run.join("/")})`;
        }
    }
    return null;
}
