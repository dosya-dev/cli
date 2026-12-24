import { fatal, EXIT } from "../output";
import { GLOBAL_FLAGS, SHORT_FLAGS, VALUE_FLAGS } from "../parse-args";
import { CONFIG_KEYS } from "../config-keys";
import { SHARE_FLAGS } from "./share-flags";

const HELP = `Generate shell completion scripts.

Usage: dosya completion <shell>

Supported shells: bash, zsh, fish

Examples:
  dosya completion bash >> ~/.bashrc
  dosya completion zsh >> ~/.zshrc
  dosya completion fish > ~/.config/fish/completions/dosya.fish`;

export function completionHelp(): void {
    console.log(HELP);
}

interface Command {
    about: string;
    /** Its subcommands, and what each of them does. */
    subs?: Record<string, string>;
    /** Its flags, next to the ones every command takes. */
    flags?: readonly string[];
    /** Words that come after a subcommand (or after the command itself, under ""). */
    words?: Record<string, readonly string[]>;
    /** It takes files or folders of this computer. */
    files?: true;
}

/**
 * All that the three scripts know. A test holds it against the help of each
 * command, so a flag that is documented is completed as well.
 */
export const COMMANDS: Record<string, Command> = {
    auth: { about: "Log in or out", subs: { login: "Authenticate with API key", logout: "Clear stored credentials" }, flags: ["api", "revoke"] },
    upload: { about: "Upload a file or folder", flags: ["folder", "recursive", "contents", "parallel", "version-of", "skip-existing"], files: true },
    download: { about: "Download a file, a folder or a zip", flags: ["output", "recursive", "zip", "connections", "force", "no-verify", "allow-sensitive"] },
    ls: { about: "List files in workspace", flags: ["folder", "query", "page", "sort"] },
    search: { about: "Search files, folders and shares", flags: ["type", "page"] },
    info: { about: "Show file metadata" },
    stat: { about: "Show file metadata" },
    tree: { about: "Print the folder tree" },
    usage: { about: "Show storage usage and quota" },
    df: { about: "Show storage usage and quota" },
    mkdir: { about: "Create a folder" },
    cp: { about: "Copy a file into a folder" },
    star: { about: "Add to favourites" },
    unstar: { about: "Remove from favourites" },
    starred: { about: "List favourites" },
    trash: { about: "Manage the trash", subs: { list: "List the trash", restore: "Restore from the trash", empty: "Empty the trash" }, flags: ["force"] },
    versions: { about: "List or restore file versions", subs: { restore: "Restore a version" } },
    share: {
        about: "Create and manage share links",
        subs: { list: "List share links", revoke: "Revoke a share link", email: "Send a link by email", bundle: "Share several files with one link" },
        flags: SHARE_FLAGS["share email"],
    },
    rm: { about: "Delete files or folders", flags: ["permanent", "force"] },
    mv: { about: "Move or rename files or folders" },
    sync: {
        about: "Bidirectional folder sync",
        subs: {
            add: "Create a sync pair", list: "List sync pairs", status: "Show pair status", run: "Sync once", watch: "Sync continuously",
            stop: "Stop the background watcher", "allow-sensitive": "Let a pair write sensitive paths", reset: "Forget what a pair has synced", remove: "Remove a pair",
        },
        flags: ["mode", "conflict", "exclude", "one-file-system", "allow-sensitive", "dry-run", "allow-deletes", "daemon", "force"],
        files: true,
    },
    verify: { about: "Check a local folder is safely on dosya", flags: ["pair", "size-only", "size-only-ok", "strict", "hash-wait", "parallel"], files: true },
    workspace: {
        about: "Manage workspaces",
        subs: { list: "List workspaces", use: "Set the default workspace", create: "Create workspace", delete: "Show where to delete a workspace" },
        flags: ["name", "id"],
    },
    member: { about: "Manage workspace members", subs: { list: "List members", roles: "List roles", invite: "Invite member" }, flags: ["email", "role"] },
    whoami: { about: "Show current user info" },
    config: {
        about: "Manage CLI configuration",
        subs: { get: "Get config value", set: "Set config value", path: "Show config path" },
        words: { get: CONFIG_KEYS, set: CONFIG_KEYS },
    },
    completion: { about: "Generate shell completion", words: { "": ["bash", "zsh", "fish"] } },
    uninstall: { about: "Remove dosya CLI and config", flags: ["force"] },
    upgrade: { about: "Upgrade to the latest version", flags: ["force", "allow-custom-host"] },
};

/** What each flag is for, and the values it can have. None of them may contain a quote, a bracket or a colon. */
const FLAGS: Record<string, { about: string; values?: readonly string[]; path?: true }> = {
    "allow-custom-host": { about: "Allow an upgrade from another host" },
    "allow-deletes": { about: "Apply deletions the safety check held back" },
    "allow-sensitive": { about: "Also write paths that can run code or grant access" },
    api: { about: "API base URL" },
    conflict: { about: "Conflict strategy", values: ["last-write-wins", "keep-both"] },
    connections: { about: "Parallel connections" },
    contents: { about: "Upload what is in the folder, without the folder" },
    daemon: { about: "Run in the background" },
    debug: { about: "Verbose diagnostic output" },
    "dry-run": { about: "Plan without transferring" },
    email: { about: "Email address" },
    exclude: { about: "Ignore glob" },
    expires: { about: "Expiration in days" },
    folder: { about: "Folder ID" },
    force: { about: "Skip confirmation" },
    "hash-wait": { about: "Seconds to wait for hashes" },
    help: { about: "Show help" },
    id: { about: "Workspace ID" },
    json: { about: "Output as JSON" },
    key: { about: "API key override" },
    lock: { about: "Lock mode", values: ["none", "view_only", "full_lock"] },
    message: { about: "Message" },
    mode: { about: "Sync mode", values: ["two-way", "push", "push-safe", "pull", "pull-safe"] },
    name: { about: "Workspace name" },
    "no-color": { about: "Disable colors" },
    "no-verify": { about: "Skip the check of the hash" },
    "one-file-system": { about: "Stay on the filesystem of the root" },
    output: { about: "Output path", path: true },
    page: { about: "Page number" },
    pair: { about: "Sync pair ID" },
    parallel: { about: "How many at once" },
    password: { about: "Password" },
    permanent: { about: "Permanent delete" },
    query: { about: "Filter by name" },
    quiet: { about: "Suppress non-essential output" },
    recursive: { about: "Include everything below a folder" },
    restrict: { about: "Only the recipients can open the link" },
    revoke: { about: "Revoke the key on the server as well" },
    role: { about: "Role", values: ["Member", "Admin", "Viewer"] },
    "size-only": { about: "Compare sizes only" },
    "size-only-ok": { about: "Accept files without a hash when the size matches" },
    "skip-existing": { about: "Skip files that are on dosya already" },
    sort: { about: "Sort order", values: ["newest", "oldest", "largest", "smallest"] },
    strict: { about: "Also fail on files that are only on dosya" },
    "strip-metadata": { about: "Serve photos without location and camera metadata" },
    timeout: { about: "Request timeout in seconds" },
    type: { about: "Filter kind", values: ["documents", "images", "videos"] },
    version: { about: "Show version" },
    "version-of": { about: "Upload as a new version of a file" },
    workspace: { about: "Workspace ID" },
    zip: { about: "Download several files as a zip" },
};

const GLOBALS = [...GLOBAL_FLAGS];

/** The short form of a flag, where the command has one. `-c` is --parallel for the commands without --connections. */
function shortOf(flag: string, command?: Command): string | undefined {
    if (flag === "parallel" && command) return "c";
    return Object.keys(SHORT_FLAGS).find(short => SHORT_FLAGS[short] === flag);
}

const spelled = (flags: readonly string[], command?: Command): string[] =>
    flags.flatMap(flag => {
        const short = shortOf(flag, command);
        return short ? [`--${flag}`, `-${short}`] : [`--${flag}`];
    });

function bashScript(): string {
    const cases = Object.entries(COMMANDS).map(([name, command]) => {
        const flags = spelled([...(command.flags ?? []), ...GLOBALS], command).join(" ");
        const lines = [`            if [[ "$cur" == -* ]]; then`, `                COMPREPLY=( $(compgen -W "${flags}" -- "$cur") )`];
        const first = [...Object.keys(command.subs ?? {}), ...(command.words?.[""] ?? [])];
        if (first.length > 0) {
            // `share` and `versions` take a target in the same place, which only the server knows.
            lines.push(`            elif [[ $COMP_CWORD -eq 2 ]]; then`, `                COMPREPLY=( $(compgen -W "${first.join(" ")}" -- "$cur") )`);
        }
        for (const [sub, words] of Object.entries(command.words ?? {})) {
            if (sub === "") continue;
            lines.push(`            elif [[ $COMP_CWORD -eq 3 && "\${COMP_WORDS[2]}" == "${sub}" ]]; then`, `                COMPREPLY=( $(compgen -W "${words.join(" ")}" -- "$cur") )`);
        }
        if (command.files) lines.push(`            else`, `                COMPREPLY=( $(compgen -f -- "$cur") )`);
        return [`        ${name})`, ...lines, `            fi`, `            return 0`, `            ;;`].join("\n");
    });
    const values = Object.entries(FLAGS).filter(([, flag]) => flag.values || flag.path).map(([name, flag]) => {
        const short = shortOf(name);
        const words = flag.values ? `-W "${flag.values.join(" ")}"` : "-f";
        return `        --${name}${short ? `|-${short}` : ""}) COMPREPLY=( $(compgen ${words} -- "$cur") ); return 0 ;;`;
    });
    return `# dosya bash completion
_dosya_completions() {
    local cur prev
    COMPREPLY=()
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"

    if [[ $COMP_CWORD -eq 1 ]]; then
        COMPREPLY=( $(compgen -W "${[...Object.keys(COMMANDS), ...spelled(GLOBALS)].join(" ")}" -- "$cur") )
        return 0
    fi

    case "$prev" in
${values.join("\n")}
    esac

    case "\${COMP_WORDS[1]}" in
${cases.join("\n")}
    esac
}
complete -F _dosya_completions dosya`;
}

function zshScript(): string {
    const specs = (flags: readonly string[], command?: Command): string[] => flags.flatMap(name => {
        const { about, values, path } = FLAGS[name];
        const value = !VALUE_FLAGS.has(name) ? "" : `:${name}:${values ? `(${values.join(" ")})` : path ? "_files" : ""}`;
        return spelled([name], command).map(form => `'${name === "exclude" ? "*" : ""}${form}[${about}]${value}'`);
    });
    const lines = (list: string[], indent: string) => list.map(spec => `${indent}${spec}`).join(" \\\n");
    const cases = Object.entries(COMMANDS).map(([name, command]) => {
        const list = specs([...(command.flags ?? []), ...GLOBALS], command);
        const first = [...Object.keys(command.subs ?? {}), ...(command.words?.[""] ?? [])];
        if (first.length > 0) list.push(`'1:${command.subs ? "subcommand" : name}:(${first.join(" ")})'`);
        const after = [...new Set(Object.values(command.subs ? command.words ?? {} : {}).flat())];
        if (after.length > 0) list.push(`'2:key:(${after.join(" ")})'`);
        list.push(command.files ? "'*:file:_files'" : "'*:target:'");
        return `                ${name})\n                    _arguments \\\n${lines(list, "                        ")}\n                    ;;`;
    });
    return `#compdef dosya
# dosya zsh completion

_dosya() {
    local -a commands
    commands=(
${Object.entries(COMMANDS).map(([name, { about }]) => `        '${name}:${about}'`).join("\n")}
    )

    _arguments -C \\
${lines([...specs(GLOBALS), "'1:command:->command'", "'*::arg:->args'"], "        ")}

    case $state in
        command)
            _describe -t commands 'dosya command' commands
            ;;
        args)
            case $words[1] in
${cases.join("\n")}
            esac
            ;;
    esac
}

_dosya`;
}

function fishScript(): string {
    const flagLine = (name: string, when: string, command?: Command): string => {
        const { about, values, path } = FLAGS[name];
        const short = shortOf(name, command);
        const value = !VALUE_FLAGS.has(name) ? "" : values ? ` -x -a '${values.join(" ")}'` : path ? " -rF" : " -x";
        return `complete -c dosya${when} -l ${name}${short ? ` -s ${short}` : ""}${value} -d '${about}'`;
    };
    const commands = Object.entries(COMMANDS).map(([name, command]) => {
        const seen = `__fish_seen_subcommand_from ${name}`;
        const subs = Object.keys(command.subs ?? {});
        const out = [`# ${name}`, `complete -c dosya -n '__fish_use_subcommand' -a '${name}' -d '${command.about}'`];
        for (const [sub, about] of Object.entries(command.subs ?? {})) {
            out.push(`complete -c dosya -n '${seen}; and not __fish_seen_subcommand_from ${subs.join(" ")}' -a '${sub}' -d '${about}'`);
        }
        for (const [sub, words] of Object.entries(command.words ?? {})) {
            out.push(`complete -c dosya -n '${seen}${sub ? `; and __fish_seen_subcommand_from ${sub}` : ""}' -a '${words.join(" ")}'`);
        }
        for (const flag of command.flags ?? []) out.push(flagLine(flag, ` -n '${seen}'`, command));
        if (command.files) out.push(`complete -c dosya -n '${seen}' -F`);
        return out.join("\n");
    });
    return `# dosya fish completion

# Disable file completions by default
complete -c dosya -f

# Global flags
${GLOBALS.map(flag => flagLine(flag, "")).join("\n")}

${commands.join("\n\n")}`;
}

export function completion(args: string[], flags: Record<string, string>): void {
    if (flags.help !== undefined) { completionHelp(); return; }

    const shell = args[0];
    if (!shell) {
        fatal("Shell required. Usage: dosya completion <bash|zsh|fish>", EXIT.USAGE);
    }

    switch (shell) {
        case "bash":
            console.log(bashScript());
            break;
        case "zsh":
            console.log(zshScript());
            break;
        case "fish":
            console.log(fishScript());
            break;
        default:
            fatal(`Unsupported shell: ${shell}. Supported: bash, zsh, fish`, EXIT.USAGE);
    }
}
