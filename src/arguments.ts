/**
 * How many arguments each command takes.
 *
 * A handler reads the arguments it knows and says nothing about the rest:
 * `dosya trash empty <id>` emptied the whole trash and `dosya share revoke a b`
 * revoked only `a`, both with exit 0. The dispatcher asks here first, before
 * any request and before any question.
 */

export interface ArgumentRule {
    /** Most arguments the handler reads, the subcommand not counted. */
    max: number;
    usage: string;
    /**
     * It writes, deletes, shares or sends something. An empty argument is then
     * refused as well: in a script it is a variable that was never set, and
     * `dosya rm "$OLD" b` used to go on and delete only `b`.
     */
    changes?: true;
    /** An empty --workspace, which would have meant the default one, is refused as it is for a command that changes something. */
    refuseEmptyWorkspace?: true;
    /** The argument (from 1) that may be empty all the same. */
    mayBeEmpty?: number;
    /** What the caller may have wanted instead. */
    hint?: string;
}

/** For commands that take a list of targets. */
const ANY = Infinity;

const QUOTES = "Put a name that contains spaces in quotes.";

/**
 * One entry per command and per subcommand ("trash empty"). A command whose
 * flags decide how many arguments it reads has a function instead.
 */
export const ARGUMENT_RULES: Record<string, ArgumentRule | ((flags: Record<string, string>) => ArgumentRule)> = {
    "auth login": { max: 0, changes: true, usage: "dosya auth login [--key -] [--api <url>]", hint: 'To pass a key, pipe it in: echo "$MY_KEY" | dosya auth login --key -' },
    "auth logout": { max: 0, changes: true, usage: "dosya auth logout [--revoke]" },
    "whoami": { max: 0, usage: "dosya whoami" },
    "ls": { max: 2, usage: "dosya ls [workspace_id] [folder_id]" },
    "search": { max: ANY, usage: "dosya search <query>" },
    "info": { max: 1, usage: "dosya info <file>", hint: QUOTES },
    "stat": { max: 1, usage: "dosya stat <file>", hint: QUOTES },
    "tree": { max: 1, usage: "dosya tree [path]", hint: QUOTES },
    "usage": { max: 0, usage: "dosya usage [--workspace <id>]" },
    "df": { max: 0, usage: "dosya df [--workspace <id>]" },
    "upload": { max: 1, changes: true, usage: "dosya upload <file-or-folder>", hint: `${QUOTES} To upload several files, put them in one folder and add --recursive.` },
    // --recursive takes one folder, also when --zip is given with it.
    "download": flags => flags.zip !== undefined && flags.recursive === undefined
        ? { max: ANY, changes: true, usage: "dosya download --zip <file...> -o files.zip" }
        : { max: 1, changes: true, usage: "dosya download <file>", hint: `${QUOTES} To download several files as one zip: dosya download --zip <file...> -o files.zip` },
    "share": { max: 1, changes: true, usage: "dosya share <file|folder>", hint: `${QUOTES} To share several files with one link: dosya share bundle <file...>` },
    "share list": { max: 0, usage: "dosya share list [--workspace <id>]" },
    "share revoke": { max: 1, changes: true, usage: "dosya share revoke <link_id>", hint: "Run it once for each link." },
    "share email": { max: 1, changes: true, usage: "dosya share email <file|folder> --email <address>", hint: QUOTES },
    "share bundle": { max: ANY, changes: true, usage: "dosya share bundle <file...>" },
    "rm": { max: ANY, changes: true, usage: "dosya rm <target...>" },
    "mv": { max: ANY, changes: true, usage: "dosya mv <target...> <dest>" },
    "cp": { max: 2, changes: true, usage: "dosya cp <file> <dest-folder>", hint: `${QUOTES} It copies one file at a time.` },
    "mkdir": { max: 1, changes: true, usage: "dosya mkdir <path>", hint: `${QUOTES} It creates one path at a time.` },
    "star": { max: ANY, changes: true, usage: "dosya star <target...>" },
    "unstar": { max: ANY, changes: true, usage: "dosya unstar <target...>" },
    "starred": { max: 0, usage: "dosya starred [--workspace <id>]" },
    "trash list": { max: 0, usage: "dosya trash list [--workspace <id>]" },
    "trash restore": { max: ANY, changes: true, usage: "dosya trash restore <id-or-name...>" },
    "trash empty": { max: 0, changes: true, usage: "dosya trash empty [--force]", hint: "It empties the whole trash. To delete one file for good: dosya rm <file_id> --permanent" },
    "versions": { max: 1, usage: "dosya versions <file>", hint: QUOTES },
    "versions restore": { max: 2, changes: true, usage: "dosya versions restore <file> <version>", hint: QUOTES },
    "sync add": { max: 2, changes: true, usage: "dosya sync add <local-dir> <ws_id:remote/path>", hint: QUOTES },
    "sync list": { max: 0, usage: "dosya sync list" },
    "sync status": { max: 1, usage: "dosya sync status [pair-id]" },
    "sync run": { max: 1, changes: true, usage: "dosya sync run [pair-id]", hint: "Without a pair id it syncs every pair." },
    "sync watch": { max: 1, changes: true, usage: "dosya sync watch [pair-id]", hint: "Without a pair id it watches every pair." },
    "sync stop": { max: 0, changes: true, usage: "dosya sync stop", hint: "It stops the background watcher, for every pair." },
    "sync allow-sensitive": { max: 2, changes: true, usage: "dosya sync allow-sensitive <pair-id> [on|off]" },
    "sync reset": { max: 1, changes: true, usage: "dosya sync reset <pair-id>" },
    "sync remove": { max: 1, changes: true, usage: "dosya sync remove <pair-id>" },
    "verify": flags => flags.pair !== undefined
        ? { max: 0, usage: "dosya verify --pair <pair-id>", hint: "With --pair, the folders come from the sync pair." }
        : { max: 2, usage: "dosya verify <local-dir> <ws_id:remote/path>", hint: QUOTES },
    "workspace list": { max: 0, usage: "dosya workspace list" },
    "workspace use": { max: 1, changes: true, usage: "dosya workspace use <workspace_id>" },
    "workspace create": { max: 0, changes: true, usage: "dosya workspace create --name <name>", hint: QUOTES },
    "workspace delete": { max: 1, changes: true, usage: "dosya workspace delete" },
    "member list": { max: 0, usage: "dosya member list [--workspace <id>]" },
    "member roles": { max: 0, usage: "dosya member roles [--workspace <id>]" },
    "member invite": { max: 0, changes: true, usage: "dosya member invite --email <email> [--role <role>]", hint: QUOTES },
    "config get": { max: 1, usage: "dosya config get [key]" },
    // An empty value is how a setting is cleared.
    "config set": { max: 2, changes: true, mayBeEmpty: 2, usage: "dosya config set <key> <value>", hint: "Put a value that contains spaces in quotes." },
    "config path": { max: 0, usage: "dosya config path" },
    "completion": { max: 1, usage: "dosya completion <bash|zsh|fish>" },
    "uninstall": { max: 0, changes: true, usage: "dosya uninstall [--force]", hint: "It removes the dosya CLI itself. To delete files on dosya: dosya rm <target...>" },
    "upgrade": { max: 0, changes: true, usage: "dosya upgrade [--force]" },
};

function ruleFor(name: string, flags: Record<string, string>): ArgumentRule | undefined {
    if (!Object.hasOwn(ARGUMENT_RULES, name)) return undefined;
    const rule = ARGUMENT_RULES[name];
    return typeof rule === "function" ? rule(flags) : rule;
}

/**
 * An argument as the message shows it: short, on one line, and never a whole
 * API key. Cut in the middle, because a long path ends in the name of the file.
 */
function quoted(arg: string): string {
    if (arg.startsWith("dos_")) return '"dos_..."';
    const clean = [...arg.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")];
    return `"${(clean.length > 80 ? [...clean.slice(0, 27), "...", ...clean.slice(-50)] : clean).join("")}"`;
}

/**
 * Why this command line must not run, or null when its arguments fit.
 * `args` is everything that is not a flag, the command first.
 */
export function argumentProblem(args: string[], flags: Record<string, string>): string | null {
    const [command, ...given] = args;
    // Handlers skip empty arguments, so `dosya trash "" empty` runs `trash
    // empty`. The rule is looked up by what would run.
    const first = given.find(a => a !== "");
    const sub = first !== undefined && ruleFor(`${command} ${first}`, flags) ? first : undefined;
    const name = sub === undefined ? command : `${command} ${sub}`;
    const rule = ruleFor(name, flags);
    if (!rule) return null; // an unknown command or subcommand: the dispatcher says so

    /** Where the command's own arguments start. */
    const start = sub === undefined ? 0 : given.indexOf(sub) + 1;

    if (rule.changes) {
        const empty = given.findIndex((a, i) => a === "" && i - start + 1 !== rule.mayBeEmpty);
        if (empty !== -1) {
            const place = empty < start ? `dosya ${command}: argument ${empty + 1}` : `dosya ${name}: argument ${empty - start + 1}`;
            return `${place} is empty, so nothing was done. In a script, check that the variable is set.\nUsage: ${rule.usage}`;
        }
    }

    // The parser knows --dry-run because `sync run` has it. No other command
    // looks at it, so `dosya rm a --dry-run` deleted a.
    if (rule.changes && flags["dry-run"] !== undefined && name !== "sync run") {
        return `dosya ${name} has no --dry-run, so nothing was done. Only dosya sync run can show what it would do.`;
    }

    if (flags.key === "") {
        return `dosya ${name}: --key is empty, so nothing was done. Give an API key, or leave the flag out to use the stored one.`;
    }
    if ((rule.changes || rule.refuseEmptyWorkspace) && flags.workspace === "") {
        return `dosya ${name}: --workspace is empty, so nothing was done. Give a workspace id, or leave the flag out to use the default workspace.`;
    }

    const own = given.slice(start);
    const extra = (rule.changes ? own : own.filter(a => a !== "")).slice(rule.max);
    if (extra.length === 0) return null;
    const names = extra.slice(0, 3).map(quoted).join(", ") + (extra.length > 3 ? ` and ${extra.length - 3} more` : "");
    const takes = rule.max === 0 ? "no arguments, only flags" : rule.max === 1 ? "one argument" : `at most ${rule.max} arguments`;
    return `Unexpected argument${extra.length === 1 ? "" : "s"} ${names}: dosya ${name} takes ${takes}. Nothing was done.\n`
        + `Usage: ${rule.usage}${rule.hint ? `\n${rule.hint}` : ""}`;
}
