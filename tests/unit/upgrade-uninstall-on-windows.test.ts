/**
 * `dosya upgrade` and `dosya uninstall` on Windows, where the file of a
 * program that is running can be renamed, but not deleted, written to or
 * replaced. The real commands run here, with those rules in front of the disk.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import pkg from "../../package.json";
import { cliOnWindows, plain, type Rules } from "../helpers/fake-windows";

// Each case starts the CLI; on a loaded machine that alone can pass the 5 s default.
setDefaultTimeout(60_000);

const OLD = "the old program", NEW = "the new program";
/** What a program that was moved out of the way is called, and one such name. */
const ASIDE = "dosya.old-*.exe";
const aside = (n: number) => `dosya.old-${String(n).padStart(16, "0")}.exe`;

let server: ReturnType<typeof Bun.serve>;
let latest: string;
let base: string, dir: string, program: string, temp: string, configDir: string, work: string;

beforeAll(() => {
    const sum = new Bun.CryptoHasher("sha256").update(NEW).digest("hex");
    server = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        fetch: req => new URL(req.url).pathname === "/api/cli/version"
            ? Response.json({ version: latest, checksums: { windows: sum, linux: sum } })
            : new Response(NEW),
    });
});
afterAll(() => { server.stop(true); });

beforeEach(() => {
    latest = "9.9.9";
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-win-")));
    dir = join(base, "Müller & Söhne (x86)", "WindowsApps");
    program = join(dir, "dosya.exe");
    temp = join(base, "Temp ü");
    configDir = join(base, "xdg", "dosya");
    work = join(base, "work");
    for (const d of [dir, temp, configDir, work]) mkdirSync(d, { recursive: true });
    writeFileSync(program, OLD);
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ api_key: "dos_x", api_base: "https://api.dosya.dev" }), { mode: 0o600 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const run = (args: string[], rules: Partial<Rules> = {}) => cliOnWindows({ program, temp, ...rules }, args, {
    DOSYA_API_BASE: `http://127.0.0.1:${server.port}`, XDG_CONFIG_HOME: join(base, "xdg"),
}, work);
const read = (file: string) => readFileSync(file, "utf8");
/** Every file in a folder with what it says. */
const inFolder = (folder: string) => readdirSync(folder).map(name => `${plain(name)}: ${read(join(folder, name))}`).sort();

describe("dosya upgrade on Windows", () => {
    it("replaces the program that is running, and moves the old one to the temp folder", async () => {
        const r = await run(["upgrade"]);
        expect(r.stderr).toBe("");
        expect(r.stdout).toEndWith("Checksum verified.\nUpgraded to 9.9.9.\n");
        expect(r.exitCode).toBe(0);
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
        expect(inFolder(temp)).toEqual([`${ASIDE}: ${OLD}`]);
        // The new program is safely on the disk before the old one makes way.
        expect(r.steps).toEqual([
            "open dosya.exe.*.tmp",
            "fsync dosya.exe.*.tmp",
            `rename dosya.exe -> ${ASIDE}`,
            "rename dosya.exe.*.tmp -> dosya.exe",
            `rename ${ASIDE} -> temp/${ASIDE}`,
        ]);
    });

    it.each([1, 2, 3, 4, 5])("leaves a whole program that starts when it is killed after step %d, and the next upgrade ends well", async killedAfter => {
        const killed = await run(["upgrade"], { killedAfter });
        expect(killed.exitCode).not.toBe(0);
        expect(killed.steps.length).toBe(killedAfter);
        const [whatStarts] = existsSync(program) ? [program] : readdirSync(dir).filter(f => f.endsWith(".exe")).map(f => join(dir, f));
        expect(read(whatStarts)).toBe(killedAfter < 4 ? OLD : NEW);

        const next = await run(["upgrade"], { program: whatStarts });
        expect([next.exitCode, next.stderr]).toEqual([0, ""]);
        expect(inFolder(dir).filter(f => !f.includes(".tmp: "))).toEqual([`dosya.exe: ${NEW}`]);
    });

    it.each([
        ["the folder takes no new file", "^open", "EPERM"],
        ["the program cannot be moved away", "^rename dosya.exe", "EBUSY"],
        ["the new one cannot take its place", "tmp -> dosya.exe$", "EPERM"],
        ["the new one cannot take its place, with another code", "tmp -> dosya.exe$", "EACCES"],
    ])("keeps the program when %s, and says what to do", async (_, step, code) => {
        const r = await run(["upgrade"], { refused: [{ step, code }] });
        expect(r.stderr).toBe(
            `error: Could not replace ${program}. Another program is using it, or you do not have the rights to change files in that folder. The version you have still works.\n` +
            `  Try again in a minute. If that does not help, open a terminal with "Run as administrator"\n` +
            `  and run: dosya upgrade\n`,
        );
        expect(r.exitCode).toBe(1);
        expect(inFolder(dir)).toEqual([`dosya.exe: ${OLD}`]);
        expect(readdirSync(temp)).toEqual([]);
    });

    it("keeps the program when a virus scanner takes the new one away", async () => {
        const r = await run(["upgrade"], { refused: [{ step: "tmp -> dosya.exe$", code: "ENOENT" }] });
        expect(r.stderr).toStartWith("error: Upgrade failed: ENOENT: no such file or directory");
        expect(r.exitCode).toBe(1);
        expect(inFolder(dir)).toEqual([`dosya.exe: ${OLD}`]);
    });

    it("says where the program is when it cannot be put back either", async () => {
        const r = await run(["upgrade"], { refused: [{ step: "-> dosya.exe$", code: "EPERM" }] });
        expect(r.exitCode).toBe(1);
        expect(inFolder(dir)).toEqual([`${ASIDE}: ${OLD}`]);
        expect(r.stderr).toContain(`Your program is now ${join(dir, readdirSync(dir)[0])}. Rename that file to dosya.exe to go on using it.`);
    });

    it("leaves the old program beside the new one when the temp folder is on another drive, until the next upgrade", async () => {
        const first = await run(["upgrade"], { tempOnOtherDrive: true });
        expect([first.exitCode, first.stderr]).toEqual([0, ""]);
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`, `${ASIDE}: ${OLD}`]);

        latest = pkg.version; // also when there is nothing newer
        const next = await run(["upgrade"], { tempOnOtherDrive: true });
        expect(next.stdout).toContain("Already on latest version");
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
    });

    it("works while a second copy runs, and removes the file of that one once it has ended", async () => {
        await run(["upgrade"]);
        const watching = join(temp, readdirSync(temp)[0]);
        const during = await run(["upgrade"], { alsoRunning: [watching] });
        expect([during.exitCode, during.stderr]).toEqual([0, ""]);
        expect(read(watching)).toBe(OLD);

        const after = await run(["upgrade"]);
        expect([after.exitCode, after.stderr]).toEqual([0, ""]);
        expect(existsSync(watching)).toBe(false);
        expect(readdirSync(temp).length).toBe(1); // its own
    });

    it("gives the program its name back when somebody starts the file a crash has left", async () => {
        const left = join(dir, aside(1));
        renameSync(program, left);
        latest = pkg.version;
        const r = await run(["upgrade"], { program: left });
        expect(r.stdout).toContain("Already on latest version");
        expect(inFolder(dir)).toEqual([`dosya.exe: ${OLD}`]);
    });
});

describe("dosya uninstall on Windows", () => {
    const LEFT = "Windows does not delete a program while it runs. Once dosya is no longer running, you can delete what is left of it: ";

    it("takes the program that is running out of its folder, and says where its file is", async () => {
        const r = await run(["uninstall", "--force"]);
        expect(r.stderr).toBe("");
        expect(r.exitCode).toBe(0);
        expect(readdirSync(dir)).toEqual([]);
        expect(existsSync(configDir)).toBe(false);
        expect(inFolder(temp)).toEqual([`${ASIDE}: ${OLD}`]);
        expect(r.stdout).toBe(
            `Removed ${configDir}\nRemoved ${program}\n${LEFT}${join(temp, readdirSync(temp)[0])}\ndosya CLI uninstalled.\n`,
        );
    });

    it("removes what upgrades have left, and names what something still runs from", async () => {
        const watching = join(temp, aside(1));
        for (const file of [watching, join(temp, aside(2)), join(dir, aside(3)), join(dir, "dosya.exe.4168736989947.tmp")]) writeFileSync(file, "an older program");
        const r = await run(["uninstall", "--force"], { alsoRunning: [watching] });
        expect([r.exitCode, r.stderr]).toEqual([0, ""]);
        expect(readdirSync(dir)).toEqual([]);
        expect(inFolder(temp)).toEqual([`${ASIDE}: an older program`, `${ASIDE}: ${OLD}`]);
        for (const name of readdirSync(temp)) expect(r.stdout).toContain(join(temp, name));
    });

    it("removes the program also when it is started from a file that was moved aside", async () => {
        writeFileSync(join(dir, aside(1)), "an older program");
        const r = await run(["uninstall", "--force"], { program: join(dir, aside(1)) });
        expect([r.exitCode, r.stderr]).toEqual([0, ""]);
        expect(r.stdout).toContain(`Removed ${program}\n${LEFT}${join(temp, aside(1))}\n`);
        expect(readdirSync(dir)).toEqual([]);
        expect(readdirSync(temp)).toEqual([aside(1)]);
    });

    it("leaves its file in the folder under another name when the temp folder is on another drive", async () => {
        const r = await run(["uninstall", "--force"], { tempOnOtherDrive: true });
        expect([r.exitCode, r.stderr]).toEqual([0, ""]);
        expect(inFolder(dir)).toEqual([`${ASIDE}: ${OLD}`]);
        expect(r.stdout).toContain(`Removed ${program}\n${LEFT}${join(dir, readdirSync(dir)[0])}\n`);
    });

    it("says what to do when the program cannot be taken out of its folder", async () => {
        const r = await run(["uninstall", "--force"], { refused: [{ step: "^rename dosya.exe", code: "EPERM" }] });
        expect(r.stderr).toBe(
            `error: Could not remove ${program}. Another program is using it, or you do not have the rights to change files in that folder.\n` +
            `  Try again in a minute. If that does not help, delete that file yourself, or open a terminal\n` +
            `  with "Run as administrator" and run: dosya uninstall --force\n`,
        );
        expect(r.exitCode).toBe(1);
        expect(inFolder(dir)).toEqual([`dosya.exe: ${OLD}`]);
        expect(r.stdout).not.toContain("uninstalled");
    });
});

describe("on other systems", () => {
    it("replaces and deletes the program itself, in the same words as before", async () => {
        const notOurs = join(dir, aside(1));
        writeFileSync(notOurs, "somebody's");
        const refused = (step: string) => ({ linux: true, refused: [{ step, code: "EACCES" }] });
        expect((await run(["upgrade"], refused("^open"))).stderr).toBe(`error: Permission denied writing to ${program}. Try: sudo dosya upgrade\n`);
        expect((await run(["upgrade"], { linux: true })).steps).toEqual(["open dosya.exe.*.tmp", "rename dosya.exe.*.tmp -> dosya.exe"]);
        expect((await run(["uninstall", "--force"], refused("dosya.exe$"))).stderr).toBe(`Could not remove ${program} - try: sudo rm ${program}\n`);
        expect((await run(["uninstall", "--force"], { linux: true })).stdout).toBe(`Removed ${program}\ndosya CLI uninstalled.\n`);
        expect(readdirSync(dir)).toEqual([aside(1)]);
        expect(readdirSync(temp)).toEqual([]);
    });
});
