import { updateConfig, configDamage, deleteConfig, loadConfig, resolveApiBase, getConfigPath, DEFAULT_API_BASE, storedKeyBaseProblem, assertSafeConfigDir } from "../config";
import { insecureApiBaseReason } from "../api-base";
import { createClient, AuthError } from "../client";
import { fatal, fatalError, log, warn, EXIT } from "../output";
import { confirm } from "../prompt";
import { backgroundWatcher, stopBackgroundWatcher } from "../sync/background";

/**
 * Where a person actually gets an API key.
 *
 * Two things were wrong with the URL this replaces,
 * `https://dosya.dev/settings/api-keys`, and each hides the other:
 *
 *   Wrong host. API keys live in the dashboard at app.dosya.dev; dosya.dev is
 *   the marketing site, which has no such page and answers a real HTTP 404.
 *
 *   Wrong path. The dashboard has no /settings child routes either, so even
 *   on the right host that path falls through to the catch-all and renders
 *   the not-found page. The dashboard is an SPA, so the server answers 200
 *   for any path and nothing that checks a status code would notice.
 *
 * One constant because this is printed from two places and they drifted apart
 * for as long as they were two literals.
 */
const API_KEYS_URL = "https://app.dosya.dev/profile/api";

const HELP = `Authenticate with the dosya.dev API.

Usage:
  dosya auth login [flags]    Authenticate with an API key
  dosya auth logout [flags]   Clear stored credentials

Flags:
  --key -         Read the API key from stdin (safe for scripts)
  --key <key>     API key as an argument - see the note below
  --api <url>     API base URL, HTTPS only (default: ${DEFAULT_API_BASE}).
                  Another host is named before the key prompt and confirmed
                  with y/N; scripts (no TTY, --key) must pass --api for it.
  --revoke        On logout, also revoke the key server-side

Environment:
  DOSYA_API_KEY   Used by every command when set, and never written to disk.

Examples:
  dosya auth login
  echo "$MY_KEY" | dosya auth login --key -
  dosya auth logout
  dosya auth logout --revoke

A key passed as an argument is recorded in your shell history and is visible
to anyone who can list processes on this machine. Prefer DOSYA_API_KEY or
--key - for anything non-interactive.`;

export function authHelp(): void {
    console.log(HELP);
}

/** Read a line from stdin without echoing it back to the terminal. */
async function promptHidden(prompt: string): Promise<string> {
    process.stdout.write(prompt);

    if (process.stdin.setRawMode) {
        process.stdin.setRawMode(true);
    }

    const chunks: Uint8Array[] = [];
    const reader = Bun.stdin.stream().getReader();

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done || !value) break;

            // Check for Ctrl+C
            if (value.includes(3)) {
                process.stdout.write("\n");
                process.exit(130);
            }

            // Check for Enter key (CR or LF)
            const cr = value.indexOf(13);
            const lf = value.indexOf(10);
            const enterIdx = cr !== -1 && lf !== -1 ? Math.min(cr, lf) : Math.max(cr, lf);
            if (enterIdx !== -1) {
                if (enterIdx > 0) chunks.push(value.slice(0, enterIdx));
                break;
            }

            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
        if (process.stdin.setRawMode) {
            process.stdin.setRawMode(false);
        }
    }

    process.stdout.write("\n");
    return Buffer.concat(chunks).toString("utf-8").trim();
}

/**
 * Read the key from stdin, the way `-` conventionally means everywhere else.
 *
 * The alternative - `--key <literal>` - writes the credential to the shell
 * history file and publishes it in the process list, where `ps` shows it to
 * every other user on a stock Linux box. A pipe is visible to neither.
 */
async function readKeyFromStdin(): Promise<string> {
    const key = (await Bun.stdin.text()).trim();
    if (!key) {
        fatal("No API key on stdin. Pipe one in: echo \"$MY_KEY\" | dosya auth login --key -", EXIT.USAGE);
    }
    return key;
}

/** Where a login would send the key, or why it refuses to. */
export type LoginBaseDecision =
    | { ok: true; base: string; /** host differs from the default: name it, and on a TTY ask first */ nonDefault: boolean }
    | { ok: false; message: string };

/**
 * Where the key goes is chosen on this command line or by the person at the
 * terminal, never by the environment alone. DOSYA_API_BASE can come from a
 * .env that a tool like direnv or a dotenv-aware shell loaded out of a cloned
 * repository, and login used to send the key to that host without naming it
 * (bounty reports 2026-12-15/16, ct_rO07 and ct_5U6Y). So:
 *
 *   - `--api <url>` names the host explicitly and is always accepted;
 *   - DOSYA_API_BASE alone is accepted only when someone is at the terminal
 *     to see the host and answer y/N (`interactive`), and refused in scripts;
 *   - any non-default host is printed before the key is typed or sent.
 */
export function loginBaseDecision(apiFlag: string | undefined, envBase: string | undefined, interactive: boolean): LoginBaseDecision {
    const base = apiFlag || envBase || DEFAULT_API_BASE;
    const nonDefault = sameOrigin(base, DEFAULT_API_BASE) !== true;
    if (!apiFlag && envBase && nonDefault && !interactive) {
        return {
            ok: false,
            message:
                `DOSYA_API_BASE is ${envBase}, and login does not send your key to a host ` +
                `the environment chose. To log in there, name it: dosya auth login --api ${envBase}. ` +
                `Otherwise unset DOSYA_API_BASE.`,
        };
    }
    return { ok: true, base, nonDefault };
}

function requireKeyShape(apiKey: string | undefined): asserts apiKey is string {
    if (!apiKey || !apiKey.startsWith("dos_")) {
        fatal(`Invalid API key. Keys start with 'dos_'. Get yours at ${API_KEYS_URL}`, EXIT.USAGE);
    }
}

export async function login(flags: Record<string, string>): Promise<void> {
    // Before anything is typed or sent: if the key would be saved inside the
    // folder we run from (a cloned repository's XDG_CONFIG_HOME or HOME), stop here.
    assertSafeConfigDir();

    // Interactive means we are about to prompt for the key: a person is at
    // the terminal and can read the host and answer. With --key (a literal or
    // stdin) the run is scripted, and only --api may choose another host.
    const interactive = !flags.key && Boolean(process.stdin.isTTY);

    let apiKey = flags.key;
    if (apiKey && apiKey !== "-") {
        // Said even on success: by the time we get here the key is already in
        // the history file, so the useful moment to mention it is now, while
        // the user still has the chance to rotate it and switch forms.
        warn(
            "a key passed as an argument is saved in your shell history and visible " +
            "in the process list. Prefer DOSYA_API_KEY, or pipe it in with --key -.",
        );
        // Obvious garbage is reported before anything else, nothing is sent.
        requireKeyShape(apiKey);
    }

    // Decide and show the destination BEFORE asking for the key, so the key
    // is never typed for a host the user has not seen.
    const decision = loginBaseDecision(flags.api, process.env.DOSYA_API_BASE, interactive);
    if (!decision.ok) fatal(decision.message, EXIT.USAGE);
    const apiBase = decision.base;
    const baseProblem = insecureApiBaseReason(apiBase);
    if (baseProblem) fatal(baseProblem, EXIT.USAGE);
    if (decision.nonDefault) {
        const origin = new URL(apiBase).origin;
        const chosenBy = flags.api ? "--api" : "DOSYA_API_BASE in your environment";
        if (interactive) {
            log(`API host: ${origin} (set by ${chosenBy}), not the default ${DEFAULT_API_BASE}.`);
            const ok = await confirm(`Send your API key to ${origin}?`);
            if (!ok) { log("Cancelled. Nothing was sent or saved."); return; }
        } else {
            warn(`sending your API key to ${origin}, not ${DEFAULT_API_BASE}.`);
        }
    }

    if (apiKey === "-") {
        apiKey = await readKeyFromStdin();
    } else if (!apiKey) {
        if (!process.stdin.isTTY) {
            fatal(
                "Cannot prompt for API key in non-interactive mode. Set DOSYA_API_KEY, " +
                "or pipe the key in with: dosya auth login --key -",
                EXIT.USAGE,
            );
        }
        apiKey = await promptHidden("Enter API key: ");
    }
    requireKeyShape(apiKey);

    const client = createClient(apiBase, apiKey);

    try {
        const data = await client.get<{ ok: boolean; user: { id: string; email: string; name: string } }>("/api/me");
        // Saved together with the base it was validated against: requireAuth
        // (storedKeyBaseProblem) only ever sends this key back to api_base,
        // whatever DOSYA_API_BASE says later. Merge rather than overwrite, so
        // an existing default_workspace survives.
        await updateConfig({ api_key: apiKey, api_base: apiBase });
        log(`Authenticated as ${data.user.name} (${data.user.email})`);
    } catch (err) {
        if (err instanceof AuthError) {
            fatal("Authentication failed: invalid API key.", EXIT.AUTH);
        }
        fatalError(err);
    }
}

/** Remove the stored key, say so, and end the background sync that runs on it. */
async function forgetKey(said: string): Promise<void> {
    deleteConfig();
    log(said);
    const watcher = backgroundWatcher();
    if (!watcher) return;
    if (watcher.ownKey) {
        log(`A background sync (pid ${watcher.pid}) goes on: it was started with a key of its own (--key or DOSYA_API_KEY). Stop it with: dosya sync stop`);
    } else if (await stopBackgroundWatcher(watcher)) {
        log(`Stopped the background sync (pid ${watcher.pid}), which used this key.`);
    } else {
        warn(`the background sync (pid ${watcher.pid}) still runs with this key and could not be stopped. End that process to stop it.`);
    }
}

/**
 * Clear the stored credential, and with --revoke destroy it server-side too.
 *
 * Without the flag this only ever deleted the local file, which reads as "the
 * key is dead" to anyone logging out of a borrowed or shared machine and is
 * not: the credential stayed valid until they remembered to open the dashboard.
 */
export async function logout(flags: Record<string, string> = {}): Promise<void> {
    // A config dir inside the project we run from is not where your key is:
    // clearing it and saying "Logged out" would leave the real one in place.
    assertSafeConfigDir();

    if (flags.revoke === undefined) {
        return forgetKey("Logged out.");
    }

    const config = await loadConfig();
    const storedKey = config?.api_key;

    // The key in it cannot be told, so it cannot be revoked. The file stays:
    // it is the only trace of a key that still works.
    const damage = config ? null : configDamage();
    if (damage) {
        fatal(`${damage} The API key in it was not revoked and may still work. Revoke it at ${API_KEYS_URL}, then remove the file with: dosya auth logout`);
    }

    if (!storedKey) {
        // DOSYA_API_KEY is not what `logout` deletes, so revoking it would be a
        // side effect nobody asked for - but letting the user believe a key died
        // when nothing happened is worse. Name the credential that is in play.
        return forgetKey(process.env.DOSYA_API_KEY
            ? `No API key stored in ${getConfigPath()}. DOSYA_API_KEY is set in your ` +
                "environment; this command does not manage it - revoke it at " +
                API_KEYS_URL
            : "Not authenticated - nothing to revoke.");
    }

    const baseProblem = storedKeyBaseProblem(config);
    if (baseProblem) fatal(baseProblem, EXIT.AUTH);
    const client = createClient(resolveApiBase(config), storedKey);

    try {
        await client.del("/api/me/api-keys/current");
    } catch (err) {
        // Only 401 proves the key is dead. A 403 - an IP allowlist, an
        // active-hours window - means it is alive and merely refused from here.
        if (err instanceof AuthError && err.status === 401) {
            return forgetKey("Stored API key is no longer valid. Cleared local credentials.");
        }
        // The local copy is the only handle left on a key that is still live -
        // deleting it here would leave the user unable to retry the revoke.
        const message = err instanceof Error ? err.message : String(err);
        fatal(
            `Could not revoke the API key: ${message}\n` +
            "  Credentials were left in place so you can retry.\n" +
            "  To clear them locally without revoking: dosya auth logout",
        );
    }

    await forgetKey("API key revoked. Logged out.");
}

/** Whether two API bases share an origin; null when either does not parse. */
function sameOrigin(a: string, b: string): boolean | null {
    try {
        return new URL(a).origin === new URL(b).origin;
    } catch {
        return null;
    }
}
