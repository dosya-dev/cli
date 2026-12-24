import { buildShareEmailBody, type ShareTarget } from "@dosya-dev/shared/share/payload";
import { validateShareExpiryDays, validateSharePassword } from "@dosya-dev/shared";
import { fatal, EXIT } from "../output";
import { GLOBAL_FLAGS, VALUE_FLAGS } from "../parse-args";

/** Lock modes accepted by every route that creates a link. */
const LOCK_MODES: readonly string[] = ["none", "view_only", "full_lock"];

/** What every command that creates a link passes on to the server; see linkOptions. */
const LINK_FLAGS = ["password", "expires", "lock", "strip-metadata", "message"];

/** The flags each share command uses, next to the ones every command takes. */
export const SHARE_FLAGS = {
    "share": LINK_FLAGS,
    "share email": ["email", "restrict", ...LINK_FLAGS],
    "share bundle": LINK_FLAGS,
    "share list": [],
    // Revoking never asks first, so there is nothing to force. Scripts pass it all the same.
    "share revoke": ["force"],
} satisfies Record<string, readonly string[]>;

export type ShareCommand = keyof typeof SHARE_FLAGS;

/**
 * Why these flags must not run, or null. A flag that the command ignored, or
 * that had no value because a variable in a script was not set, used to make a
 * link that is open to anyone while the caller believed it was protected.
 */
export function shareFlagProblem(command: ShareCommand, flags: Record<string, string>): string | null {
    const used: readonly string[] = SHARE_FLAGS[command];
    const unused = Object.keys(flags).filter(f => !used.includes(f) && !GLOBAL_FLAGS.has(f));
    if (unused.length > 0) {
        const takes = used.length > 0 ? `It takes ${used.map(f => `--${f}`).join(", ")}.` : "It takes only the global flags, such as --workspace and --json.";
        const hint = unused.includes("email") || unused.includes("restrict")
            ? "\nTo email a link: dosya share email <file|folder> --email <address>" : "";
        return `dosya ${command} does not use ${unused.map(f => `--${f}`).join(", ")}, so nothing was done. ${takes}${hint}`;
    }
    // Blanks count as empty: the server trims a password down to nothing. A
    // note may be empty, since who can open the link does not depend on it.
    const empty = Object.keys(flags).find(f => f !== "message" && VALUE_FLAGS.has(f) && flags[f].trim() === "");
    if (empty !== undefined) {
        return `--${empty} is empty, so nothing was done. Give it a value, or leave the flag out. In a script, check that the variable is set.`;
    }
    return null;
}

/** Parse `7d` / `30` into a day count. */
function parseExpires(raw: string): number {
    const match = raw.match(/^(\d+)d?$/);
    if (!match) fatal("Invalid --expires format. Use e.g. '7d' or '30'.", EXIT.USAGE);
    const days = parseInt(match[1], 10);
    if (days < 1) fatal("--expires must be at least 1 day.", EXIT.USAGE);
    return days;
}

/**
 * The options of a new link, under the names every create route reads. Checked
 * here, before the resolver walks a path and burns a round trip: a short
 * --password or an --expires past the ceiling is a usage error, and the CLI
 * knowing that locally is the difference between an instant correction and
 * a 400 arriving after a directory lookup. The password and expiry rules are
 * shared with the API, so the sentence is identical.
 */
export function linkOptions(flags: Record<string, string>): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (flags.lock !== undefined && !LOCK_MODES.includes(flags.lock)) {
        fatal(`Invalid --lock value: ${flags.lock}. Must be one of: ${LOCK_MODES.join(", ")}.`, EXIT.USAGE);
    }
    if (flags.lock === "full_lock" && flags.password === undefined) {
        fatal("--lock full_lock requires --password.", EXIT.USAGE);
    }
    const pwProblem = validateSharePassword(flags.password, { lockMode: flags.lock });
    if (pwProblem) fatal(pwProblem, EXIT.USAGE);
    if (flags.password !== undefined) body.password = flags.password;
    if (flags.expires !== undefined) {
        const days = parseExpires(flags.expires);
        const expiryProblem = validateShareExpiryDays(days);
        if (expiryProblem) fatal(expiryProblem, EXIT.USAGE);
        body.expires_in_days = days;
    }
    if (flags.lock !== undefined) body.lock_mode = flags.lock;
    if (flags.message?.trim()) body.message = flags.message.trim();
    return applyStripMetadataFlag(body, flags);
}

/**
 * `--strip-metadata`: ask the API (migration 0183) to serve photos through the
 * link without their EXIF/XMP/IPTC - GPS position, camera, capture time. The
 * stored file is untouched; only what leaves through the link changes. Sent
 * only when the flag is present, so every existing invocation builds the body
 * it always did.
 */
export function applyStripMetadataFlag(body: Record<string, unknown>, flags: Record<string, string>): Record<string, unknown> {
    if (flags["strip-metadata"] !== undefined) body.strip_metadata = true;
    return body;
}

/**
 * The body for POST /api/{files,folders}/:id/share-email, built by the same
 * shared builder the desktop app and the extension use - `emails[]` plus an
 * explicit `restrict_to_recipients`, never the legacy singular `email`.
 * `--email` takes one address or a comma-separated list; `--restrict` makes
 * the link open only for those addresses (each proves their inbox with a code).
 */
export function buildShareEmailFlagsBody(target: ShareTarget, flags: Record<string, string>): Record<string, unknown> {
    return buildShareEmailBody({
        target,
        emails: splitEmails(flags.email),
        message: flags.message,
        password: flags.password || null,
        restrictToRecipients: flags.restrict !== undefined,
        stripMetadata: flags["strip-metadata"] !== undefined,
    });
}

/** `--email a@b.com,c@d.com` -> both addresses, blanks dropped. */
export function splitEmails(raw: string | undefined): string[] {
    return (raw ?? "").split(",").map(e => e.trim()).filter(e => e.length > 0);
}
