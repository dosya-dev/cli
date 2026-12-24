import { createClient, type DosyaClient } from "../client";
import { requireAuth } from "../config";
import { printTable, printJson, timeAgo, fatal, fatalError, log, debug, EXIT } from "../output";
import { isValidEmail } from "@dosya-dev/shared";

const HELP = `Manage workspace members on dosya.dev.

Usage:
  dosya member list [flags]              List workspace members
  dosya member roles [flags]             List the workspace's roles (built-in and custom)
  dosya member invite --email <e> [flags]  Invite a member

Flags:
  --workspace, -w <id>   Workspace ID (required if no default set)
  --email <email>        Email address to invite
  --role <role>          Role to invite into (default: the built-in Member). A
                         built-in name (Admin, Member, Viewer), a role id, or a
                         custom role's name as shown by 'dosya member roles'.
                         A name that several roles have is refused: pass the id
  --json, -j             Output as JSON

Examples:
  dosya member list --workspace ws_abc123
  dosya member roles --workspace ws_abc123
  dosya member invite --email alice@example.com --workspace ws_abc123
  dosya member invite --email bob@co.com --role Admin -w ws_abc123
  dosya member invite --email cat@co.com --role "Ops Lead" -w ws_abc123`;

export function memberHelp(): void {
    console.log(HELP);
}

interface Member {
    user_id: string;
    name: string;
    email: string;
    role_id: string;
    joined_at: number;
}

interface TeamResponse {
    ok: boolean;
    members: Member[];
    invites: { id: string; email: string; role_id: string; created_at: number }[];
    stats: { members: number; pending: number };
}

/** One row of GET /api/roles: the four built-ins plus this workspace's custom roles. */
export interface RoleRow {
    id: string;
    name: string;
    is_builtin?: boolean;
    is_custom?: boolean;
    permissions: Record<string, boolean>;
}

interface RolesResponse {
    ok: boolean;
    roles: RoleRow[];
    all_permissions: string[];
}

/** The role's display name, or the id itself when the list does not know it. */
export function roleNameOf(roleId: string, roles: RoleRow[]): string {
    return roles.find(r => r.id === roleId)?.name ?? roleId;
}

function isCustomRole(r: RoleRow): boolean {
    return r.is_custom === true || r.is_builtin === false;
}

/** Every role with this name, built-in and custom, whatever the case. */
function rolesNamed(name: string, roles: RoleRow[]): RoleRow[] {
    const wanted = name.trim().toLowerCase();
    return roles.filter(r => r.name.trim().toLowerCase() === wanted);
}

/** How the invite endpoint spells the built-in roles. GET /api/roles has them in lower case. */
const BUILT_IN_NAMES: Record<string, string> = { role_admin: "Admin", role_member: "Member", role_viewer: "Viewer" };

/**
 * Turn a `--role` value into what the invite endpoint accepts.
 *
 * It takes any role id as-is, and the built-in names only as it spells them
 * itself. What it cannot do is name a CUSTOM role: "Ops Lead" had to be typed
 * as its role_xxx id, which nothing in the CLI ever showed. So a name that one
 * role has, whatever the case, becomes what the endpoint knows that role by.
 *
 * A name several roles share is refused rather than guessed: a workspace can
 * hold a custom "Viewer" with an admin's permissions, and that one used to win
 * over the built-in Viewer. The owner role does not count, nobody can be
 * invited into it. Anything else passes through, so the server's own "Invalid
 * role" names the problem.
 */
export function resolveRoleFlag(role: string, roles: RoleRow[]): string {
    if (roles.some(r => r.id === role)) return role;
    const hits = rolesNamed(role, roles).filter(r => r.id !== "role_owner");
    if (hits.length > 1) {
        const list = hits.map(h => `${h.id} (${isCustomRole(h) ? "custom" : "built-in"})`).join(", ");
        throw new Error(`Role name "${role}" is ambiguous: ${list}. Nobody was invited. Pass the id of the one you mean: --role <id>`);
    }
    if (hits.length === 0) return role;
    return BUILT_IN_NAMES[hits[0].id] ?? hits[0].id;
}

async function getRoles(client: DosyaClient, workspaceId: string): Promise<RolesResponse> {
    const params = new URLSearchParams({ workspace_id: workspaceId });
    return await client.get<RolesResponse>(`/api/roles?${params}`);
}

/**
 * Best-effort role list for name resolution. Listing roles is its own
 * permission; a role that may list members but not roles still gets a member
 * list, with ids where names would have been.
 */
async function tryGetRoles(client: DosyaClient, workspaceId: string): Promise<RoleRow[]> {
    try {
        return (await getRoles(client, workspaceId)).roles ?? [];
    } catch (err) {
        debug(`roles unavailable (${(err as Error).message}); showing role ids`);
        return [];
    }
}

export async function memberList(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { memberHelp(); return; }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const workspaceId = flags.workspace || config?.default_workspace;
    if (!workspaceId) {
        fatal("Workspace ID required. Use --workspace <id>", EXIT.USAGE);
    }

    try {
        // Use URLSearchParams for safe encoding
        const params = new URLSearchParams({ workspace_id: workspaceId });
        const [data, roles] = await Promise.all([
            client.get<TeamResponse>(`/api/team?${params}`),
            tryGetRoles(client, workspaceId),
        ]);

        if (flags.json !== undefined) {
            printJson(data);
            return;
        }

        if (data.members.length === 0) {
            log("No members found.");
            return;
        }

        // Names, not ids: role_c9f2... told nobody anything about a custom role.
        // One that has a built-in role's name says that it is not that role.
        const roleCell = (roleId: string): string => {
            const own = roles.find(r => r.id === roleId);
            const shared = own && isCustomRole(own) && rolesNamed(own.name, roles).some(r => !isCustomRole(r));
            return `${roleNameOf(roleId, roles)}${shared ? " (custom)" : ""}`;
        };
        const rows = data.members.map(m => [
            m.name,
            m.email,
            roleCell(m.role_id),
            timeAgo(m.joined_at),
        ]);

        printTable(["NAME", "EMAIL", "ROLE", "JOINED"], rows);

        if (data.invites.length > 0) {
            log(`\n${data.invites.length} pending invite(s)`);
        }
    } catch (err) {
        fatalError(err);
    }
}

/** `dosya member roles`: the roles `--role` can name, custom ones included. */
export async function memberRoles(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { memberHelp(); return; }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const workspaceId = flags.workspace || config?.default_workspace;
    if (!workspaceId) {
        fatal("Workspace ID required. Use --workspace <id>", EXIT.USAGE);
    }

    try {
        const data = await getRoles(client, workspaceId);

        if (flags.json !== undefined) {
            printJson(data);
            return;
        }

        const roles = data.roles ?? [];
        if (roles.length === 0) {
            log("No roles found.");
            return;
        }

        const total = data.all_permissions?.length ?? 0;
        const rows = roles.map(r => {
            const granted = Object.values(r.permissions ?? {}).filter(Boolean).length;
            return [
                r.id,
                r.name,
                r.is_custom === true || r.is_builtin === false ? "custom" : "built-in",
                total > 0 ? `${granted} of ${total}` : String(granted),
            ];
        });

        // Whole, on a narrow terminal too: --role takes the id and the name.
        printTable(["ID", "NAME", "TYPE", "PERMISSIONS"], rows, { cut: false });
    } catch (err) {
        fatalError(err);
    }
}

export async function memberInvite(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { memberHelp(); return; }

    // An empty value is a variable that was never set, not a wish for Member.
    if (flags.role !== undefined && flags.role.trim() === "") {
        fatal("--role is empty, so nobody was invited. Give a role, or leave the flag out for the built-in Member.", EXIT.USAGE);
    }

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);

    const workspaceId = flags.workspace || config?.default_workspace;
    const email = flags.email;

    if (!workspaceId) {
        fatal("Workspace ID required. Use --workspace <id>", EXIT.USAGE);
    }
    if (!email) {
        fatal("Email required. Usage: dosya member invite --email <email>", EXIT.USAGE);
    }
    if (!isValidEmail(email)) {
        fatal("Invalid email address.", EXIT.USAGE);
    }

    // A custom role's name resolves to its id here; see resolveRoleFlag. With
    // no --role it is the built-in Member: a custom role that is also called
    // Member is not looked at, and the server knows the built-in one by name.
    let role = "Member";
    let roles: RoleRow[] = [];
    if (flags.role !== undefined) {
        roles = await tryGetRoles(client, workspaceId);
        try {
            role = resolveRoleFlag(flags.role, roles);
        } catch (err) {
            return fatal((err as Error).message, EXIT.USAGE);
        }
    }

    try {
        await client.post("/api/team/invite", {
            workspace_id: workspaceId,
            email,
            role,
        });

        if (flags.json !== undefined) {
            printJson({ ok: true, email, role, workspace_id: workspaceId });
            return;
        }

        const given = roles.find(r => r.id === role);
        log(`Invited ${email} as ${roleNameOf(role, roles)}${given && isCustomRole(given) ? ` (custom role ${given.id})` : ""}`);
    } catch (err) {
        fatalError(err);
    }
}
