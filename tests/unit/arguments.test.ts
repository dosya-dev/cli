// The table of how many arguments each command takes (src/arguments.ts). What
// the CLI does with it is tested in extra-arguments.test.ts.
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { ARGUMENT_RULES, argumentProblem } from "../../src/arguments";
import { parseArgs } from "../../src/parse-args";

const SRC = join(import.meta.dir, "../../src");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
const all = (text: string, re: RegExp) => [...text.matchAll(re)].map(m => m[1]);

/** Every command in the dispatcher's switch, with the subcommands its handler tells apart. */
function dispatched(): Map<string, string[]> {
    const main = read("index.ts");
    const start = main.indexOf("switch (command)");
    const blocks = main.slice(start, main.indexOf("default:", start)).split(/\bcase "/).slice(1);
    const out = new Map<string, string[]>();
    for (const block of blocks) out.set(block.slice(0, block.indexOf('"')), all(block, /\bsub === "([^"]+)"/g));
    // These read their subcommand themselves.
    out.set("trash", all(read("commands/trash.ts"), /\bsub === "([^"]+)"/g));
    out.set("share", all(read("commands/share.ts"), /\bsub === "([^"]+)"/g));
    out.set("versions", all(read("commands/versions.ts"), /\bargs\[0\] === "([^"]+)"/g));
    const sync = read("commands/sync.ts");
    out.set("sync", all(sync.slice(sync.indexOf("export async function sync(")), /\bcase "([^"]+)"/g));
    return out;
}

describe("the argument table", () => {
    it("has an entry for every command and subcommand the CLI runs", () => {
        const missing: string[] = [];
        for (const [command, subs] of dispatched()) {
            for (const name of subs.length > 0 ? subs.map(s => `${command} ${s}`) : [command]) {
                if (!Object.hasOwn(ARGUMENT_RULES, name)) missing.push(name);
            }
        }
        expect(missing).toEqual([]);
        // These two also run without a subcommand.
        expect(Object.keys(ARGUMENT_RULES)).toEqual(expect.arrayContaining(["share", "versions"]));
    });

    it("has no entry for a command that is gone", () => {
        const known = dispatched();
        const stale = Object.keys(ARGUMENT_RULES).filter(name => {
            const [command, sub] = name.split(" ");
            return !known.has(command) || (sub !== undefined && !known.get(command)!.includes(sub));
        });
        expect(stale).toEqual([]);
    });

    it("lets every command have its own arguments, and refuses one more", () => {
        for (const [name, entry] of Object.entries(ARGUMENT_RULES)) {
            for (const flags of [{}, { zip: "" }, { recursive: "" }, { zip: "", recursive: "" }, { pair: "p" }] as Record<string, string>[]) {
                const rule = typeof entry === "function" ? entry(flags) : entry;
                const max = Number.isFinite(rule.max) ? rule.max : 600;
                const fits = Array.from({ length: max }, (_, i) => `a${i}`);
                expect({ name, flags, problem: argumentProblem([...name.split(" "), ...fits], flags) }).toEqual({ name, flags, problem: null });
                if (!Number.isFinite(rule.max)) continue;
                const problem = argumentProblem([...name.split(" "), ...fits, "one-too-many"], flags);
                expect(problem).toContain('Unexpected argument "one-too-many"');
                expect(problem).toContain(`Usage: ${rule.usage}`);
                expect(rule.usage.startsWith(`dosya ${name}`)).toBe(true);
            }
        }
    });

    it("knows the flags that change the count", () => {
        expect(argumentProblem(["download", "a", "b"], {})).toContain('"b"');
        expect(argumentProblem(["download", "a", "b"], { zip: "" })).toBeNull();
        // --recursive wins over --zip and takes one folder.
        expect(argumentProblem(["download", "a", "b"], { zip: "", recursive: "" })).toContain('"b"');
        expect(argumentProblem(["verify", "dir", "ws_a:x"], {})).toBeNull();
        expect(argumentProblem(["verify", "dir"], { pair: "p1" })).toContain('"dir"');
    });

    it("leaves unknown commands and subcommands to the dispatcher", () => {
        for (const line of [["nonsense", "a", "b"], ["auth"], ["auth", "nonsense", "a"], ["trash"], ["sync", "nonsense"], ["constructor", "a"], ["toString"], ["workspace", ""]]) {
            expect(argumentProblem(line, {})).toBeNull();
        }
    });
});

describe("empty arguments", () => {
    it("are refused by every command that changes something, wherever they are", () => {
        for (const [name, entry] of Object.entries(ARGUMENT_RULES)) {
            const rule = typeof entry === "function" ? entry({}) : entry;
            const problem = argumentProblem([...name.split(" "), ""], {});
            if (rule.changes) expect(problem).toContain(`dosya ${name}: argument 1 is empty`);
            else expect(problem).toBeNull();
        }
        expect(argumentProblem(["mv", "a", "", "dest"], {})).toContain("argument 2 is empty");
        expect(argumentProblem(["trash", "", "empty"], {})).toContain("dosya trash: argument 1 is empty");
        expect(argumentProblem(["versions", "", "restore", "a.pdf", "2"], {})).toContain("dosya versions: argument 1 is empty");
    });

    it("do not hide an extra one, and may only clear a setting's value", () => {
        expect(argumentProblem(["config", "set", "default_workspace", ""], {})).toBeNull();
        expect(argumentProblem(["config", "set", "default_workspace", "", "ws_b"], {})).toContain('"ws_b"');
        expect(argumentProblem(["config", "set", "", "ws_b"], {})).toContain("argument 1 is empty");
        expect(argumentProblem(["tree", "", "a", "b"], {})).toContain('"b"');
    });
});

describe("--dry-run", () => {
    it("is refused by every command that changes something, but not by sync run, which has it", () => {
        for (const [name, entry] of Object.entries(ARGUMENT_RULES)) {
            const rule = typeof entry === "function" ? entry({}) : entry;
            const problem = argumentProblem(name.split(" "), { "dry-run": "" });
            if (rule.changes && name !== "sync run") expect(problem).toContain(`dosya ${name} has no --dry-run, so nothing was done.`);
            else expect(problem).toBeNull();
        }
    });
});

describe("the message", () => {
    it("names several extra arguments without listing thousands", () => {
        const many = Array.from({ length: 5000 }, (_, i) => `f${i}.txt`);
        const problem = argumentProblem(["trash", "empty", ...many], {})!;
        expect(problem).toContain('"f0.txt", "f1.txt", "f2.txt" and 4997 more');
        expect(problem.length).toBeLessThan(400);
    });

    it("does not repeat an API key, control characters or a very long argument", () => {
        const key = argumentProblem(["auth", "login", "dos_live_secret"], {})!;
        expect(key).not.toContain("secret");
        expect(key).toContain("--key -");
        expect(argumentProblem(["whoami", "a\u001b[31mb\nc"], {})).toContain('"a?[31mb?c"');
        expect(argumentProblem(["whoami", "x".repeat(5000)], {})!.length).toBeLessThan(300);
        expect(argumentProblem(["mkdir", "a", "Büro Köln"], {})).toContain('"Büro Köln"');
    });
});

describe("documented command lines", () => {
    /** Split a shell line the way sh does, as far as the examples need it. */
    function words(line: string): string[] {
        const code = line.replace(/\s#.*$/, "").split(/\s(?:&&|\|\||\||>>?|2>)/)[0];
        return [...code.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(m => m[0].replace(/^(["'])(.*)\1$/, "$2"));
    }

    const lines: string[] = [];
    for (const file of ["index.ts", ...readdirSync(join(SRC, "commands")).map(f => `commands/${f}`)]) {
        const help = read(file).match(/Examples:\n([\s\S]*?)`;/)?.[1] ?? "";
        // An explanation after the command is set apart by two or more spaces.
        lines.push(...all(help, /^ {2}(dosya .*)$/gm).map(l => l.split(/ {2,}/)[0]));
    }
    lines.push(...all(readFileSync(join(SRC, "../README.md"), "utf8"), /^(dosya .*)$/gm));

    it("all fit the table", () => {
        expect(lines.length).toBeGreaterThan(80);
        for (const line of lines) {
            const { args, flags } = parseArgs(words(line.replace(/\s*\\$/, "")).slice(1));
            expect({ line, problem: argumentProblem(args, flags) }).toEqual({ line, problem: null });
        }
    });
});
