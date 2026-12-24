import { createClient } from "../client";
import { requireAuth, updateConfig } from "../config";
import { printTable, printJson, fatal, fatalError, log, EXIT } from "../output";
import { formatBytes } from "@dosya-dev/shared";

/** The part of the workspace settings where its owner deletes it. */
const DELETE_URL = "https://app.dosya.dev/settings#section-danger";

const HELP = `Manage workspaces on dosya.dev.

Usage:
  dosya workspace list                 List all workspaces
  dosya workspace use <id>             Set the default workspace
  dosya workspace create --name <n>    Create a new workspace
  dosya workspace delete               Show where to delete one (web app only)

Flags:
  --name <name>     Workspace name (required for create)
  --id <id>         Workspace ID (alternative for use)
  --json, -j        Output as JSON

Deleting a workspace takes a code that we send by email, so it is done in the
web app: switch to the workspace there, then open
${DELETE_URL}

Examples:
  dosya workspace list
  dosya workspace use ws_abc123
  dosya workspace create --name "My Project"`;

export function workspaceHelp(): void {
    console.log(HELP);
}

interface Workspace {
    id: string;
    name: string;
    slug: string;
    /** The API reports usage as `storage_used_bytes`, plus a `storage` summary. */
    storage_used_bytes?: number;
    storage?: { used?: number; total?: number };
}

interface WorkspacesResponse {
    ok: boolean;
    workspaces: Workspace[];
}

function storageUsed(ws: Workspace): number | undefined {
    return ws.storage?.used ?? ws.storage_used_bytes;
}

export async function workspaceList(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { workspaceHelp(); return; }

    const { apiKey, apiBase } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    try {
        const data = await client.get<WorkspacesResponse>("/api/workspaces");

        if (flags.json !== undefined) {
            printJson(data);
            return;
        }

        if (data.workspaces.length === 0) {
            log("No workspaces found.");
            return;
        }

        const rows = data.workspaces.map(ws => {
            const used = storageUsed(ws);
            return [ws.id, ws.name, used === undefined ? "-" : formatBytes(used)];
        });

        printTable(["ID", "NAME", "STORAGE"], rows);
    } catch (err) {
        fatalError(err);
    }
}

export async function workspaceCreate(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { workspaceHelp(); return; }

    const { apiKey, apiBase } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const name = flags.name;
    if (!name) {
        fatal("Workspace name required. Usage: dosya workspace create --name <name>", EXIT.USAGE);
    }

    try {
        // The API nests the new record under `workspace`
        const data = await client.post<{ ok: boolean; workspace: Workspace }>("/api/workspaces", { name });

        if (flags.json !== undefined) {
            printJson(data);
            return;
        }

        const ws = data.workspace;
        if (!ws?.id) {
            fatal("Workspace created but the server returned an unexpected response.");
        }

        log(`Created workspace: ${ws.name} (${ws.id})`);
    } catch (err) {
        fatalError(err);
    }
}

export async function workspaceUse(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { workspaceHelp(); return; }

    const wsId = args[0] || flags.id;
    if (!wsId) {
        fatal("Workspace ID required. Usage: dosya workspace use <workspace_id>", EXIT.USAGE);
    }
    await requireAuth(flags.key);

    await updateConfig({ default_workspace: wsId });

    if (flags.json !== undefined) {
        printJson({ ok: true, default_workspace: wsId });
    } else {
        log(`Default workspace set to ${wsId}`);
    }
}

/**
 * Deleting a workspace takes a code from an email and its name typed once
 * more, and only the web app asks for both. So there is no question here and
 * no request: the server would refuse it.
 */
export function workspaceDelete(_args: string[], flags: Record<string, string>): void {
    if (flags.help !== undefined) { workspaceHelp(); return; }

    fatal(`A workspace is deleted in the web app, with a code that we send by email. Switch to the workspace there, then open ${DELETE_URL}`);
}
