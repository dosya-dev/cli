// The completion scripts know every command, flag and setting that the help
// documents, and nothing that the parser refuses.
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runCli } from "../helpers";
import { COMMANDS } from "../../src/commands/completion";
import { CONFIG_KEYS } from "../../src/config-keys";
import { ARGUMENT_RULES } from "../../src/arguments";
import { GLOBAL_FLAGS, SHORT_FLAGS, VALUE_FLAGS, parseArgs } from "../../src/parse-args";

setDefaultTimeout(60_000);

const script = async (shell: string) => (await runCli(["completion", shell])).stdout;

/** What bash offers for a line that ends in the word under the cursor. */
async function bashOffers(line: string[]): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), "dosya-completion-"));
    try {
        const file = join(dir, "c.bash");
        writeFileSync(file, `${await script("bash")}\nCOMP_WORDS=("$@")\nCOMP_CWORD=$(($# - 1))\n_dosya_completions\nprintf '%s\\n' "\${COMPREPLY[@]}"\n`);
        const run = Bun.spawnSync(["bash", file, "dosya", ...line]);
        expect(run.stderr.toString()).toBe("");
        return run.stdout.toString().split("\n").filter(Boolean);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("shell completions", () => {
    it("know every command and subcommand", () => {
        for (const rule of Object.keys(ARGUMENT_RULES)) {
            const [command, sub] = rule.split(" ");
            expect(COMMANDS[command]).toBeDefined();
            if (sub) expect(Object.keys(COMMANDS[command].subs ?? {})).toContain(sub);
        }
    });

    it("know every flag in the help of a command", async () => {
        const missing: string[] = [];
        await Promise.all(Object.entries(COMMANDS).map(async ([name, command]) => {
            const { stdout } = await runCli([name, "--help"]);
            const known = new Set([...(command.flags ?? []), ...GLOBAL_FLAGS]);
            // The left column of the flag list, and the usage lines of the command itself.
            const documented = stdout.split("\n").filter(l => /^ {2,6}--?[a-z]/.test(l) || l.includes(`dosya ${name} `)).flatMap(l => {
                const own = /^ {2,6}--?[a-z]/.test(l) ? l.trimStart().split(/\s{2,}/)[0] : l;
                return [...own.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map(m => m[1]);
            });
            for (const flag of new Set(documented)) if (!known.has(flag)) missing.push(`${name} --${flag}`);
        }));
        expect(missing).toEqual([]);
    });

    it("offer no flag that the parser refuses", () => {
        for (const command of Object.values(COMMANDS)) {
            for (const flag of command.flags ?? []) {
                expect(parseArgs([`--${flag}`, ...(VALUE_FLAGS.has(flag) ? ["x"] : [])]).flags).toHaveProperty(flag);
            }
        }
    });

    it.each(["bash", "zsh", "fish"])("carry all of it into the %s script", async shell => {
        const text = await script(shell);
        for (const word of ["verify", "one-file-system", "skip-existing", "no-verify", "hash-wait", "revoke", ...CONFIG_KEYS]) expect(text).toContain(word);
        expect(text).not.toContain("undefined");
    });

    it.each(["bash", "zsh", "fish"])("give %s a script it can read", async shell => {
        if (!Bun.which(shell)) return;
        const dir = mkdtempSync(join(tmpdir(), "dosya-completion-"));
        try {
            const file = join(dir, "script");
            writeFileSync(file, await script(shell));
            const run = Bun.spawnSync([shell, "-n", file]);
            expect(run.stderr.toString()).toBe("");
            expect(run.exitCode).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("bash offers what fits the place", async () => {
        if (!Bun.which("bash")) return;
        expect(await bashOffers(["ver"])).toEqual(["versions", "verify"]);
        expect(await bashOffers(["config", "set", ""])).toEqual([...CONFIG_KEYS]);
        expect(await bashOffers(["sync", "al"])).toEqual(["allow-sensitive"]);
        expect(await bashOffers(["sync", "add", "--mode", "pu"])).toEqual(["push", "push-safe", "pull", "pull-safe"]);
        expect(await bashOffers(["share", "x", "--re"])).toEqual(["--restrict"]);
        expect(await bashOffers(["upload", "--sk"])).toEqual(["--skip-existing"]);
        expect(await bashOffers(["rm", "x", "--time"])).toEqual(["--timeout"]);
    });

    it("the short forms are the ones of the parser", async () => {
        const fish = await script("fish");
        for (const [short, long] of Object.entries(SHORT_FLAGS)) expect(fish).toContain(`-l ${long} -s ${short}`);
    });
});
