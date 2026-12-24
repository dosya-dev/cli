import { existsSync, renameSync, unlinkSync, copyFileSync, openSync, writeSync, fchmodSync, fsyncSync, closeSync } from "fs";
import { randomInt } from "crypto";
import pkg from "../../package.json";
import { loadConfig, resolveApiBase } from "../config";
import { isCompiledBinary } from "../runtime";
import { log, warn, fatal, EXIT } from "../output";
import { isTrustedUpgradeBase, isDowngrade, isValidChecksum, TRUSTED_UPGRADE_ORIGIN } from "./upgrade-policy";
import { installedProgram, isRefused, removeLeftovers, replaceProgram, REFUSED } from "./windows-program";

const HELP = `Upgrade the dosya CLI to the latest version.

Usage: dosya upgrade [flags]

Flags:
  --force, -f          Upgrade even if already on latest, or to an older version
  --allow-custom-host  Install from an api_base other than the official API
  --help, -h           Show help

The binary is downloaded from ${TRUSTED_UPGRADE_ORIGIN} regardless of api_base,
unless you pass --allow-custom-host. The published checksum comes from the same
host as the download, so it shows the bytes arrived intact - not who sent them.

Examples:
  dosya upgrade
  dosya upgrade --force`;

export function upgradeHelp(): void {
    console.log(HELP);
}

interface VersionManifest {
    version: string;
    /** sha256 hex digests keyed by platform, published by the release workflow. */
    checksums?: Record<string, string>;
}

function getPlatform(): string {
    const os = process.platform;
    const arch = process.arch;

    if (os === "linux" && arch === "x64") return "linux";
    if (os === "darwin" && arch === "arm64") return "mac-arm64";
    if (os === "darwin" && arch === "x64") return "mac-x64";
    if (os === "win32" && arch === "x64") return "windows";

    fatal(`Unsupported platform: ${os}-${arch}`, EXIT.ERROR);
}

function sha256(bytes: ArrayBuffer): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export async function upgrade(flags: Record<string, string>): Promise<void> {
    if (flags.help !== undefined) { upgradeHelp(); return; }

    if (!isCompiledBinary()) {
        fatal(
            "dosya upgrade only works on an installed dosya binary. " +
            "You are running from source - use git to update this checkout instead.",
            EXIT.USAGE,
        );
    }

    const currentVersion = pkg.version;
    const onWindows = process.platform === "win32";
    const binaryPath = onWindows ? installedProgram(process.execPath) : process.execPath;
    const platform = getPlatform();
    const apiBase = resolveApiBase(await loadConfig()).replace(/\/$/, "");

    // Before anything is fetched. This command writes an executable over the
    // running binary, and the checksum it verifies is published by the same
    // host that serves the download, so the host is the trust anchor - not the
    // checksum. api_base is set by DOSYA_API_BASE, `dosya config set api_base`
    // or `dosya auth login --api`, none of which validate it.
    if (!isTrustedUpgradeBase(apiBase)) {
        if (flags["allow-custom-host"] === undefined) {
            fatal(
                `Refusing to upgrade from ${apiBase}.\n` +
                `  This installs a binary over ${binaryPath}, and the checksum that would\n` +
                `  verify it is published by that same host, so it cannot vouch for itself.\n` +
                `  Only ${TRUSTED_UPGRADE_ORIGIN} (or a loopback address) is trusted here.\n` +
                `  Unset DOSYA_API_BASE, or run: dosya config set api_base ${TRUSTED_UPGRADE_ORIGIN}\n` +
                `  If you deliberately host your own builds, pass --allow-custom-host.`,
                EXIT.USAGE,
            );
        }
        warn(
            `Installing from ${apiBase}, not ${TRUSTED_UPGRADE_ORIGIN}. ` +
            `--allow-custom-host means you are trusting that host to replace ${binaryPath}.`,
        );
    }

    if (onWindows) removeLeftovers(binaryPath); // the program an earlier upgrade could only move away

    log(`Current version: ${currentVersion}`);
    log("Checking for updates...");

    let manifest: VersionManifest;
    try {
        const res = await fetch(`${apiBase}/api/cli/version`, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) {
            fatal(`Could not check for updates (HTTP ${res.status}). Try again later.`, EXIT.NETWORK);
        }
        manifest = (await res.json()) as VersionManifest;
    } catch {
        fatal(`Could not reach ${apiBase}. Check your connection.`, EXIT.NETWORK);
    }

    const latestVersion = manifest.version;
    const isForce = flags.force !== undefined;

    if (latestVersion === currentVersion && !isForce) {
        log(`Already on latest version (${currentVersion}).`);
        return;
    }

    if (isDowngrade(currentVersion, latestVersion) && !isForce) {
        fatal(
            `Refusing to install ${latestVersion} over ${currentVersion} - that is not an upgrade.\n` +
            `  Moving backwards would reinstall bugs this version already fixed.\n` +
            `  Pass --force if you meant to do this.`,
            EXIT.ERROR,
        );
    }

    const expectedChecksum = manifest.checksums?.[platform];
    if (!expectedChecksum) {
        fatal(
            `The server did not publish a checksum for ${platform}, so this upgrade cannot be verified. ` +
            `Download the binary manually from https://dosya.dev/developer/cli/ instead.`,
            EXIT.ERROR,
        );
    }

    if (!isValidChecksum(expectedChecksum)) {
        fatal(
            `The server published a malformed checksum for ${platform}, so this upgrade ` +
            `cannot be verified. This is a broken release rather than a tampered download - ` +
            `report it, and install manually from https://dosya.dev/developer/cli/ meanwhile.`,
            EXIT.ERROR,
        );
    }

    log(`Latest version:  ${latestVersion}`);
    log("Downloading...");

    let binary: ArrayBuffer;
    try {
        const res = await fetch(`${apiBase}/api/cli/latest?platform=${platform}`, {
            signal: AbortSignal.timeout(300_000),
        });
        if (!res.ok) {
            fatal(`Download failed: HTTP ${res.status}`, EXIT.NETWORK);
        }
        binary = await res.arrayBuffer();
    } catch {
        fatal("Download failed. Check your connection.", EXIT.NETWORK);
    }

    // Verify before anything touches disk
    const actualChecksum = sha256(binary);
    // Lowercased on both sides: the digest we compute is lowercase hex, and a
    // release that published uppercase would otherwise never match.
    const wantChecksum = expectedChecksum.toLowerCase();
    if (actualChecksum !== wantChecksum) {
        fatal(
            `Checksum mismatch - refusing to install.\n` +
            `  expected: ${wantChecksum}\n` +
            `  actual:   ${actualChecksum}`,
            EXIT.ERROR,
        );
    }
    log("Checksum verified.");

    let tmpPath: string | null = null;
    try {
        tmpPath = writeNewBinaryTemp(binaryPath, new Uint8Array(binary));

        // Sign on macOS so Gatekeeper doesn't kill the replaced binary
        if (process.platform === "darwin") {
            try {
                const proc = Bun.spawnSync(["ldid", "-S", tmpPath]);
                if (proc.exitCode !== 0) {
                    // ldid not available, try clearing the quarantine attribute
                    Bun.spawnSync(["xattr", "-d", "com.apple.quarantine", tmpPath]);
                }
            } catch {
                // Signing not available, continue anyway
            }
        }

        if (onWindows) {
            replaceProgram(binaryPath, tmpPath);
        } else {
            try {
                renameSync(tmpPath, binaryPath);
            } catch {
                // rename may fail across filesystems, try copy
                copyFileSync(tmpPath, binaryPath);
                unlinkSync(tmpPath);
            }
        }
    } catch (err) {
        if (tmpPath && existsSync(tmpPath)) {
            try { unlinkSync(tmpPath); } catch {}
        }

        const msg = (err as Error).message;
        if (onWindows && isRefused(err)) {
            fatal(
                `Could not replace ${binaryPath}. ${REFUSED} The version you have still works.\n` +
                `  Try again in a minute. If that does not help, open a terminal with "Run as administrator"\n` +
                `  and run: dosya upgrade`,
                EXIT.ERROR,
            );
        }
        if (onWindows) fatal(`Upgrade failed: ${msg}`, EXIT.ERROR);
        if (msg.includes("permission") || msg.includes("EACCES") || msg.includes("EPERM")) {
            fatal(`Permission denied writing to ${binaryPath}. Try: sudo dosya upgrade`, EXIT.ERROR);
        }
        fatal(`Upgrade failed: ${msg}`, EXIT.ERROR);
    }

    log(`Upgraded to ${latestVersion}.`);
}

/**
 * Write the new binary beside the old one under a fresh random name, created
 * with O_EXCL so a planted file or symlink at that name is refused rather
 * than followed (the fixed "<binary>.tmp" name let anyone who can write the
 * install directory point it at another file, which upgrade then overwrote
 * and made 0755, also under sudo). The mode is set on the open descriptor,
 * never by path. Returns the temp path, ready to rename.
 */
export function writeNewBinaryTemp(binaryPath: string, bytes: Uint8Array): string {
    const tmpPath = `${binaryPath}.${process.pid}${randomInt(1_000_000_000)}.tmp`;
    const fd = openSync(tmpPath, "wx", 0o700);
    try {
        let off = 0;
        while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
        fchmodSync(fd, 0o755);
        // The old program makes way for it there, so a power cut must not find it half written.
        if (process.platform === "win32") fsyncSync(fd);
    } catch (err) {
        closeSync(fd);
        try { unlinkSync(tmpPath); } catch {}
        throw err;
    }
    closeSync(fd);
    return tmpPath;
}
