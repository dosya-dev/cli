import { apiErrorCode, createClient, DosyaClient, type ApiResponse } from "../client";
import { requireAuth } from "../config";
import { ApiError, httpErrorMessage, mayHaveArrived, NetworkError } from "../errors";
import { jsonErrorBody, printTable, printJson, fatal, fatalError, log, targetFailureOutcome, EXIT } from "../output";
import { Resolver, refuseRoot } from "../resolver";
import { getLongTimeout } from "../runtime";
import { buildShareEmailFlagsBody, linkOptions, shareFlagProblem, splitEmails, SHARE_FLAGS, type ShareCommand } from "./share-flags";
import { shareEndpoint, type ShareTarget } from "@dosya-dev/shared/share/payload";
import { isValidEmail, validateShareBundle } from "@dosya-dev/shared";

const HELP = `Create and manage share links on dosya.dev.

Usage:
  dosya share <file|folder> [flags]           Create a share link for a file or folder
  dosya share list [flags]                    List the workspace's share links
  dosya share revoke <link_id>                Revoke a share link
  dosya share email <file|folder> --email <e> Create a link and email it (comma-separate several)
  dosya share bundle <file...> [flags]        Share several files as one link

Link flags (share, share email and share bundle):
  --password <pwd>     Password-protect the link (at least 8 characters)
  --expires <days>     Expiration (e.g. "7d" or "30")
  --lock <mode>        Lock mode: none, view_only, full_lock (full_lock needs --password)
  --strip-metadata     Serve photos without location, camera and capture-time metadata
  --message <text>     A note for the people who open the link (share email also mails it)

Email flags (share email):
  --email <address>    Who gets the link by email (comma-separate several)
  --restrict           The link opens only for the recipients

Other flags:
  --workspace, -w <id> Workspace for path lookups / listing
  --json, -j           Output as JSON

A flag that is empty, or that the command does not use, is refused before
anything is shared. Only --message may be empty: the link then has no note.
Every run of 'share email' makes a new link and emails everybody again.

Examples:
  dosya share report.pdf --expires 7d --password "correct-horse"
  dosya share beach.jpg --strip-metadata   The recipient gets the photo without its GPS position
  dosya share ./Designs          Share a whole folder - files added later are included
  dosya share list -w ws_abc123
  dosya share revoke lnk_abc123
  dosya share email report.pdf --email a@b.com
  dosya share email report.pdf --email a@b.com,c@d.com --restrict
  dosya share bundle a.pdf b.pdf --expires 14d`;

export function shareHelp(): void {
    console.log(HELP);
}

interface ShareLink {
    id: string;
    token: string;
    url: string;
    lock_mode: string;
    expires_at: number | null;
    created_at: number;
}

/** A refusal has `error`, and in `raw` all that the server sent with it. */
interface Refusal {
    error?: string;
    raw?: { link_id?: string; share_url?: string };
}

/**
 * Ask once for a new link. Without an answer of the API the link may exist all
 * the same, and asking again would make a second one: `lost` says so.
 */
async function requestLink<T>(client: DosyaClient, path: string, body: unknown, lost = "the link may exist", timeout?: number): Promise<ApiResponse<T & Refusal>> {
    const message = `We got no answer, so ${lost}. Check 'dosya share list' before you run this again.`;
    let res: ApiResponse<T & Refusal>;
    try {
        res = await client.request<T & Refusal>(path, { method: "POST", body, once: true, timeout });
    } catch (err) {
        throw mayHaveArrived(err) ? new NetworkError(message) : err;
    }
    // Without a body of the API something in between gave up waiting for it.
    if (res.status >= 500 && !res.data.raw) throw new ApiError(message, res.status);
    return res;
}

const refusalOf = ({ data, status }: ApiResponse<Refusal>) => new ApiError(data.error || httpErrorMessage(status), status, apiErrorCode(data));

async function shareCreate(args: string[], flags: Record<string, string>, body: Record<string, unknown>, client: DosyaClient, defaultWorkspace?: string): Promise<void> {
    const target = args[0];
    if (!target) {
        fatal("File or folder required. Usage: dosya share <file|folder>", EXIT.USAGE);
    }

    const resolved = await new Resolver(client).resolve(target, { workspace: flags.workspace, defaultWorkspace, eitherKind: true });
    refuseRoot(resolved);
    if (resolved.type !== "file" && resolved.type !== "folder") {
        fatal("share creates a link for a file or a folder. Use 'dosya share bundle' for many files.", EXIT.USAGE);
    }

    // A folder link resolves its contents at access time, so files added later
    // are covered too - and hidden or locked items inside it never are.
    const path = resolved.type === "folder"
        ? `/api/folders/${encodeURIComponent(resolved.id)}/share`
        : `/api/files/${encodeURIComponent(resolved.id)}/share`;

    const res = await requestLink<{ ok: boolean; link: ShareLink }>(client, path, body);
    if (!res.ok) throw refusalOf(res);
    const { data } = res;

    if (flags.json !== undefined) {
        printJson(data);
        return;
    }
    log(data.link.url);
    if (data.link.expires_at) {
        log(`Expires: ${new Date(data.link.expires_at * 1000).toLocaleDateString()}`);
    }
}

interface ShareListItem {
    link_id: string;
    display_name: string;
    status: string;
    expires_at: number | null;
    view_count: number;
    download_count: number;
    url: string;
}

interface SharePage {
    ok: boolean;
    links: ShareListItem[];
    stats: { total: number; active: number; expiring: number; total_views: number };
    next_cursor?: string | null;
}

const sharePage = (client: DosyaClient, workspaceId: string, cursor?: string) =>
    client.get<SharePage>(`/api/shares?${new URLSearchParams({ workspace_id: workspaceId, ...(cursor ? { cursor } : {}) })}`);

async function shareList(flags: Record<string, string>, client: DosyaClient, defaultWorkspace?: string): Promise<void> {
    const workspaceId = flags.workspace || defaultWorkspace;
    if (!workspaceId) {
        fatal("Workspace ID required. Use --workspace <id> or set a default: dosya config set default_workspace <id>", EXIT.USAGE);
    }

    // The server gives 100 at a time, and counts what is in the answer.
    const { next_cursor: more, ...data } = await sharePage(client, workspaceId);
    for (let cursor = more; cursor;) {
        const page = await sharePage(client, workspaceId, cursor);
        data.links.push(...page.links);
        for (const key of ["total", "active", "expiring", "total_views"] as const) data.stats[key] += page.stats[key];
        cursor = page.next_cursor;
    }

    if (flags.json !== undefined) {
        printJson(data);
        return;
    }

    const links = data.links ?? [];
    if (links.length === 0) {
        log("No share links.");
        return;
    }

    printTable(
        ["NAME", "STATUS", "EXPIRES", "VIEWS", "LINK ID"],
        links.map(l => [
            l.display_name,
            l.status,
            l.expires_at ? new Date(l.expires_at * 1000).toLocaleDateString() : "never",
            String(l.view_count),
            l.link_id,
        ]),
    );
    if (data.stats) {
        log(`\n${data.stats.total} link(s), ${data.stats.active} active, ${data.stats.total_views} total views`);
    }
}

async function shareRevoke(args: string[], flags: Record<string, string>, client: DosyaClient): Promise<void> {
    const linkId = args[0];
    if (!linkId) {
        fatal("Link id required. Usage: dosya share revoke <link_id>", EXIT.USAGE);
    }
    try {
        await client.post(`/api/shares/${encodeURIComponent(linkId)}/revoke`);
    } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
            if (flags.json !== undefined) printJson({ ok: true, already_revoked: true });
            else log("Link was already revoked.");
            return;
        }
        throw err;
    }
    if (flags.json !== undefined) printJson({ ok: true, revoked: linkId });
    else log(`Revoked ${linkId}`);
}

/** The answer to `share email`. */
interface ShareEmailAnswer {
    share_url: string;
    access_mode?: string;
    failed?: string[];
}

/** The server mails one address after the other before it answers. */
const SHARE_EMAIL_TIMEOUT_MS = 120_000;

async function shareEmail(args: string[], flags: Record<string, string>, options: Record<string, unknown>, client: DosyaClient, defaultWorkspace?: string): Promise<void> {
    const target = args[0];
    if (!target) {
        fatal("File or folder required. Usage: dosya share email <file|folder> --email <address>", EXIT.USAGE);
    }
    const emails = splitEmails(flags.email);
    if (emails.length === 0) {
        fatal("Email required. Use --email <address>.", EXIT.USAGE);
    }
    const badEmail = emails.find(e => !isValidEmail(e.toLowerCase()));
    if (badEmail) fatal(`Invalid email address: ${badEmail}`, EXIT.USAGE);

    const resolved = await new Resolver(client).resolve(target, { workspace: flags.workspace, defaultWorkspace, eitherKind: true });
    refuseRoot(resolved);
    if (resolved.type !== "file" && resolved.type !== "folder") {
        fatal("share email targets a file or a folder.", EXIT.USAGE);
    }

    const shareTarget: ShareTarget = resolved.type === "folder"
        ? { kind: "folder", folderId: encodeURIComponent(resolved.id) }
        : { kind: "file", fileIds: [encodeURIComponent(resolved.id)] };
    const body = { ...options, ...buildShareEmailFlagsBody(shareTarget, flags) };

    const res = await requestLink<ShareEmailAnswer>(
        client, shareEndpoint(shareTarget, "email"), body, "the link may exist and the emails may be sent", getLongTimeout(SHARE_EMAIL_TIMEOUT_MS),
    );
    const { data } = res;
    if (!res.ok) {
        const err = refusalOf(res);
        // When no mail could be sent the server takes the link back. Where that
        // failed as well its sentence says so, and it names the link that is left.
        const { link_id, share_url } = data.raw ?? {};
        if (flags.json === undefined || !share_url) throw err;
        console.error(`error: ${err.message}`);
        printJson({ ...jsonErrorBody(err.message, EXIT.ERROR, err), link_id, share_url });
        process.exit(EXIT.ERROR);
    }

    // The mail to one address can fail while the others get theirs. The server
    // then answers without an error and lists those addresses in lower case.
    const notMailed = (data.failed ?? []).map(e => e.toLowerCase());
    const sent = emails.filter(e => !notMailed.includes(e.toLowerCase()));
    const failures = notMailed.map(address => ({
        target: emails.find(e => e.toLowerCase() === address) ?? address,
        error: "the email could not be sent",
    }));
    const outcome = failures.length > 0 ? targetFailureOutcome(failures, [], sent.length) : null;

    if (flags.json !== undefined) printJson(outcome ? { ...data, ...outcome.json, failures } : data);
    else {
        // Say who can open it: an emailed link is public unless --restrict was given.
        const reach = data.access_mode === "restricted"
            ? "only the recipients can open it"
            : "anyone with the link can open it";
        if (sent.length > 0) log(`Emailed ${sent.join(", ")} (${reach}): ${data.share_url}`);
        if (outcome) {
            console.error(`Not sent to ${failures.map(f => f.target).join(", ")}. Send the link yourself: ${data.share_url}`);
            console.error("Do not run the command again: that makes a second link and emails everybody once more.");
        }
    }
    if (outcome) process.exit(outcome.exitCode);
}

async function shareBundle(args: string[], flags: Record<string, string>, options: Record<string, unknown>, client: DosyaClient, defaultWorkspace?: string): Promise<void> {
    if (args.length === 0) {
        fatal("Usage: dosya share bundle <file...>", EXIT.USAGE);
    }
    // Before the resolver walks every argument: 101 paths is a usage error, and
    // finding that out after N lookups is the slow way to learn it.
    const countProblem = validateShareBundle(args.length);
    if (countProblem) fatal(countProblem, EXIT.USAGE);

    const resolver = new Resolver(client);
    const resolved = await resolver.resolveMany(args, { workspace: flags.workspace, defaultWorkspace });
    const nonFile = resolved.find(r => r.type !== "file");
    if (nonFile) fatal(`share bundle takes files only; "${nonFile.name}" is a folder.`, EXIT.USAGE);
    // Again for what the patterns matched: one argument can be many files.
    const matchProblem = validateShareBundle(resolved.length);
    if (matchProblem) fatal(matchProblem, EXIT.USAGE);

    const res = await requestLink<{ ok: boolean; link: ShareLink & { file_count: number } }>(
        client, "/api/files/share-bundle", { file_ids: resolved.map(r => r.id), ...options },
    );
    if (!res.ok) throw refusalOf(res);
    const { data } = res;

    if (flags.json !== undefined) printJson(data);
    else log(`${data.link.url}  (${data.link.file_count} files)`);
}

export async function share(args: string[], flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { shareHelp(); return; }

    const sub = args[0];
    // Every flag is settled before the first request: a link that lacks what
    // was asked for must never exist, not even for a moment.
    const command = Object.hasOwn(SHARE_FLAGS, `share ${sub}`) ? `share ${sub}` as ShareCommand : "share";
    const problem = shareFlagProblem(command, flags);
    if (problem) fatal(problem, EXIT.USAGE);
    const options = linkOptions(flags);

    const { apiKey, apiBase, config } = await requireAuth(flags.key);
    const client = createClient(apiBase, apiKey);
    const defaultWorkspace = config?.default_workspace;

    try {
        if (sub === "list") return await shareList(flags, client, defaultWorkspace);
        if (sub === "revoke") return await shareRevoke(args.slice(1), flags, client);
        if (sub === "email") return await shareEmail(args.slice(1), flags, options, client, defaultWorkspace);
        if (sub === "bundle") return await shareBundle(args.slice(1), flags, options, client, defaultWorkspace);
        // Default: create a link for the given file.
        return await shareCreate(args, flags, options, client, defaultWorkspace);
    } catch (err) {
        fatalError(err);
    }
}
