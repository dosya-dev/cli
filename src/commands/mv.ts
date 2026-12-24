import { ApiError, AuthError, createClient, type DosyaClient } from "../client";
import { requireAuth } from "../config";
import { printJson, fatal, fatalError, log, targetFailureOutcome, EXIT } from "../output";
import { Resolver, assertSameWorkspace, refuseRoot, workspaceOf, type Resolved } from "../resolver";
import { validateFileName, validateFolderName } from "@dosya-dev/shared";

const HELP = `Move or rename files and folders on dosya.dev.

Usage:
  dosya mv <target> <new-name>        Rename (single target, bare name)
  dosya mv <target...> <dest-folder>  Move into a folder

<target> and <dest-folder> may be ids or paths. A bare workspace (ws_id:) as
the destination moves into the workspace root. Both ends must be in the same
workspace. The name of a folder at the top of the workspace means "into it".

Flags:
  --workspace, -w <id>   Workspace for path lookups (or set a default)
  --json, -j             Output as JSON

Examples:
  dosya mv report.pdf final.pdf              Rename
  dosya mv report.pdf reports/2026           Move into a folder
  dosya mv report.pdf archive                The same, when there is a folder "archive"
  dosya mv a.txt b.txt archive               Move both into archive
  dosya mv fld_abc ws_xyz:                    Move a folder to the root`;

export function mvHelp(): void {
    console.log(HELP);
}

/** A bare name is a rename target: no path separator, no ws prefix, not an id. */
function looksLikeName(s: string): boolean {
    return !s.includes("/") && !s.includes(":") && !/^(file|fld|ws)_/.test(s);
}

/**
 * The folder a bare name stands for: the one at the top of the item's
 * workspace, as for several sources, `cp`, and `mv` on every computer. Null
 * when there is none, or when it is the item itself: then it is a new name.
 */
async function folderNamed(client: DosyaClient, resolver: Resolver, src: Resolved, name: string): Promise<Resolved | null> {
    if (!src.workspaceId) return null;
    try {
        const folder = await resolver.folderAtTop(src.workspaceId, name);
        if (!folder || folder.id === src.id) return null;
        // An id only carries the workspace in use, which need not be its own.
        return await workspaceOf(client, src) === folder.workspaceId ? folder : null;
    } catch (err) {
        // That workspace may be closed to this key although the item is not.
        const refused = err instanceof AuthError || (err instanceof ApiError && err.status < 500);
        if (refused && src.name === src.id) return null;
        throw err;
    }
}

/**
 * Whether a refused move is done all the same: the first try worked, only its
 * answer was lost, and the repeat found the item in its new place. Servers
 * from before the code say it in a sentence alone.
 */
function movedBefore(err: unknown): boolean {
    return err instanceof ApiError && err.repeated && err.status === 400
        && (err.code === "same_place" || /^(File is already in this folder|Folder is already here)$/.test(err.message));
}

export async function mv(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { mvHelp(); return; }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    if (args.length < 2) {
        fatal("Usage: dosya mv <target...> <dest>", EXIT.USAGE);
    }

    const dest = args[args.length - 1];
    const sources = args.slice(0, -1);
    const opts = { workspace: flags.workspace, defaultWorkspace: config?.default_workspace };
    const isJson = flags.json !== undefined;

    try {
        const resolver = new Resolver(client);
        let named: Resolved | null = null;
        let srcs: Resolved[] = [];

        // One source and a bare name: into the folder of that name, or a rename.
        if (sources.length === 1 && looksLikeName(dest)) {
            const src = await resolver.resolve(sources[0], { ...opts, eitherKind: true });
            named = await folderNamed(client, resolver, src, dest);
            srcs = [src];
        }
        if (srcs.length === 1 && !named) {
            const src = srcs[0];
            refuseRoot(src);
            // Checked after the resolve because files and folders have rules
            // and words of their own, and named as a usage error rather than a
            // bare 400. Same function the route runs. `looksLikeName` already
            // excluded path separators, so this is catching length and the
            // remaining character policy.
            const nameProblem = src.type === "file" ? validateFileName(dest) : validateFolderName(dest);
            if (nameProblem) fatal(nameProblem, EXIT.USAGE);
            if (src.type === "file") {
                await client.put(`/api/files/${encodeURIComponent(src.id)}/rename`, { name: dest });
            } else {
                await client.put(`/api/folders/${encodeURIComponent(src.id)}/rename`, { name: dest });
            }
            if (isJson) printJson({ ok: true, action: "rename", id: src.id, name: dest });
            else log(`Renamed to ${dest}`);
            return;
        }

        // Move: destination is a folder (id "" = workspace root).
        const destFolder = named ?? await resolver.resolve(dest, { ...opts, expect: "folder" });
        const destId = destFolder.id || null;
        if (!named) srcs = await resolver.resolveMany(sources, { ...opts, eitherKind: true });

        let moved = 0;
        const failures: { target: string; error: string }[] = [];
        const errors: unknown[] = [];
        for (const s of srcs) {
            try {
                if (destId === null || s.id === "") await assertSameWorkspace(client, s, destFolder, "Moving");
                if (s.type === "file") {
                    await client.put(`/api/files/${encodeURIComponent(s.id)}/move`, { folder_id: destId });
                } else {
                    await client.put(`/api/folders/${encodeURIComponent(s.id)}/move`, { parent_id: destId });
                }
                moved++;
            } catch (err) {
                if (movedBefore(err)) {
                    moved++;
                    continue;
                }
                failures.push({ target: s.name, error: (err as Error).message });
                errors.push(err);
            }
        }

        // A paused service exits 75 and --json carries the standard failure
        // fields, as every other command does; see targetFailureOutcome.
        const outcome = failures.length > 0 ? targetFailureOutcome(failures, errors, moved) : null;
        if (isJson) {
            printJson({ ...(outcome ? outcome.json : { ok: true }), action: "move", moved, dest: destId, failures });
        } else {
            for (const f of failures) console.error(`Failed: ${f.target}: ${f.error}`);
            log(`Moved ${moved} item(s)${named ? ` into ${named.name}/` : ""}.`);
        }
        if (outcome) process.exit(outcome.exitCode);
    } catch (err) {
        fatalError(err);
    }
}
