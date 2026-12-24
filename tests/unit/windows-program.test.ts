/**
 * The steps in which `dosya upgrade` and `dosya uninstall` replace and remove
 * the program that runs on Windows, one by one. What the commands say is in
 * upgrade-uninstall-on-windows.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { installedProgram, removeLeftovers, removeProgram, replaceProgram, type Disk } from "../../src/commands/windows-program";
import { plain, windowsRules, type Rules } from "../helpers/fake-windows";

const OLD = "the old program", NEW = "the new program";
const ASIDE = "dosya.old-*.exe";
const MARK = ".old-0123456789abcdef";

let base: string, dir: string, program: string, newFile: string, temp: string;
let waits: { ms: number; dir: string[] }[];

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-win-")));
    dir = join(base, "WindowsApps");
    temp = join(base, "Temp");
    for (const d of [dir, temp]) mkdirSync(d);
    program = join(dir, "dosya.exe");
    newFile = join(dir, "dosya.exe.4168736989947.tmp");
    writeFileSync(program, OLD);
    writeFileSync(newFile, NEW);
    waits = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const read = (file: string) => readFileSync(file, "utf8");
const inFolder = (folder: string) => readdirSync(folder).map(name => `${plain(name)}: ${read(join(folder, name))}`).sort();
/** The disk of a Windows machine. Every wait is noted, with what the program's folder held meanwhile. */
function disk(rules: Partial<Rules> = {}): Disk {
    const windows = windowsRules({ program, temp, ...rules });
    return { rename: windows.rename, remove: windows.remove, wait: ms => waits.push({ ms, dir: inFolder(dir) }), temp: rules.temp ?? temp };
}

describe("replacing the program", () => {
    it("tries again when a virus scanner holds the new file, and has the old program in place meanwhile", () => {
        replaceProgram(program, newFile, disk({ refused: [{ step: "tmp -> dosya.exe$", code: "EPERM", times: 3 }] }));
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
        expect(inFolder(temp)).toEqual([`${ASIDE}: ${OLD}`]);
        expect(waits.map(w => w.ms)).toEqual([100, 200, 400]);
        for (const w of waits) expect(w.dir).toEqual([`dosya.exe.*.tmp: ${NEW}`, `dosya.exe: ${OLD}`]);
    });

    it("gives up after three seconds, with the old program in place", () => {
        expect(() => replaceProgram(program, newFile, disk({ refused: [{ step: "tmp -> dosya.exe$", code: "EBUSY" }] }))).toThrow("EBUSY");
        expect(waits.reduce((sum, w) => sum + w.ms, 0)).toBe(3100);
        expect(read(program)).toBe(OLD);
    });

    it("does not try again when waiting cannot help", () => {
        expect(() => replaceProgram(program, newFile, disk({ refused: [{ step: "tmp -> dosya.exe$", code: "ENOENT" }] }))).toThrow("ENOENT");
        expect(waits).toEqual([]);
        expect(read(program)).toBe(OLD);
    });

    it("waits for the way back too, when the old program is held for a moment", () => {
        replaceProgram(program, newFile, disk({ refused: [
            { step: "tmp -> dosya.exe$", code: "EPERM", times: 1 },
            { step: "^rename dosya.old-.* -> dosya.exe$", code: "EPERM", times: 2 },
        ] }));
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
    });

    it("goes on when another upgrade fills the place between the two renames", () => {
        const { rename, ...rest } = disk();
        let other = true;
        replaceProgram(program, newFile, { ...rest, rename(from, to) {
            if (from === newFile && other) {
                other = false;
                writeFileSync(program, "the same new program, and it runs already");
                throw Object.assign(new Error("EPERM"), { code: "EPERM" });
            }
            rename(from, to);
        } });
        expect(read(program)).toBe(NEW);
        expect(inFolder(dir)).toContain(`${ASIDE}: ${OLD}`); // for the next upgrade
    });

    it("works on the real disk, with the temp folder of the system, when nothing else is given", () => {
        const systemTemp = process.env.TMPDIR;
        process.env.TMPDIR = temp;
        try {
            replaceProgram(program, newFile);
            expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
            expect(inFolder(temp)).toEqual([`${ASIDE}: ${OLD}`]);
            expect(removeProgram(program)).toEqual([]); // nothing runs from these files
            expect([readdirSync(dir), readdirSync(temp)]).toEqual([[], []]);
        } finally {
            if (systemTemp === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = systemTemp;
        }
    });

    it("puts the new program where none is", () => {
        rmSync(program);
        replaceProgram(program, newFile, disk({ program: newFile }));
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`]);
        expect(readdirSync(temp)).toEqual([]);
    });
});

describe("where the program belongs", () => {
    it("is where it runs from", () => {
        for (const name of ["dosya.exe", "dosya", "my dosya (2).exe", "dosya.old.exe", "dosya.old-1.exe"]) {
            const path = join(dir, name);
            expect(installedProgram(path, disk())).toBe(path);
        }
        expect(inFolder(dir)).toEqual([`dosya.exe.*.tmp: ${NEW}`, `dosya.exe: ${OLD}`]);
    });

    it("is beside it when it was moved aside, and a program that is there stays", () => {
        const moved = join(dir, `dosya${MARK}.exe`);
        writeFileSync(moved, "an older program");
        expect(installedProgram(moved, disk({ program: moved }))).toBe(program);
        expect([read(program), read(moved)]).toEqual([OLD, "an older program"]);

        rmSync(program);
        expect(installedProgram(moved, disk({ program: moved }))).toBe(program);
        expect(read(program)).toBe("an older program");
    });
});

describe("removing what upgrades have left", () => {
    /** Names that are close to ours, but somebody else's. */
    const NOT_OURS = [
        "dosya.old.exe", "dosya.old-1.exe", "dosya.old-20260102.exe", "dosya.old-0123456789abcdeg.exe", `dosya${MARK}0.exe`,
        `dosya${MARK}`, `dosya${MARK}.exe.bak`, `dosya${MARK}.zip`, `my dosya${MARK}.exe`, `dosya2${MARK}.exe`, `dosya-${MARK}.exe`,
        "dosya.exe.tmp", "dosya.exe.12a.tmp", "dosya.exe..tmp", "dosya.exe.123.tmp.bak", "my dosya.exe.123.tmp", "dosyaXexe.123.tmp", "dosya.123.tmp",
    ];

    it("touches nothing but files with exactly our names", () => {
        rmSync(newFile);
        for (const name of NOT_OURS) for (const folder of [dir, temp]) writeFileSync(join(folder, name), "somebody's");
        writeFileSync(join(temp, "dosya.exe.123.tmp"), "somebody's"); // we make those beside the program only
        const elsewhere = join(base, "somebody's.exe");
        writeFileSync(elsewhere, "somebody's");
        symlinkSync(elsewhere, join(dir, `dosya${MARK}.exe`));
        mkdirSync(join(temp, `dosya${MARK}.exe`));
        const before = [readdirSync(dir), readdirSync(temp)];

        expect(removeLeftovers(program, { fresh: true }, disk())).toEqual([]);
        expect([readdirSync(dir), readdirSync(temp)]).toEqual(before);
        expect(read(elsewhere)).toBe("somebody's");
    });

    it("keeps a file that something still runs from where it is, and says so", () => {
        const [free, inUse, inUseInTemp] = [join(dir, "dosya.old-000000000000000a.exe"), join(dir, `dosya${MARK}.exe`), join(temp, "DOSYA.OLD-00000000000000AB.EXE")];
        for (const file of [free, inUse, inUseInTemp]) writeFileSync(file, "an older program");
        expect(removeLeftovers(program, {}, disk({ alsoRunning: [inUse, inUseInTemp] }))).toEqual([inUse, inUseInTemp]);
        expect(inFolder(dir)).toEqual([`dosya.exe.*.tmp: ${NEW}`, `dosya.exe: ${OLD}`, `${ASIDE}: an older program`]);
    });

    it("leaves a new file that another upgrade may be about to put in place", () => {
        removeLeftovers(program, {}, disk());
        expect(read(newFile)).toBe(NEW);
        const twoHoursAgo = Date.now() / 1000 - 2 * 60 * 60;
        utimesSync(newFile, twoHoursAgo, twoHoursAgo);
        removeLeftovers(program, {}, disk());
        expect(inFolder(dir)).toEqual([`dosya.exe: ${OLD}`]);
    });

    it("takes the program's own name as it is, whatever is in it", () => {
        const named = join(dir, "dosya [x64] (1)+.exe");
        writeFileSync(named, OLD);
        for (const name of [`dosya [x64] (1)+${MARK}.exe`, `dosya x (1)${MARK}.exe`, `dosya x 11${MARK}.exe`]) writeFileSync(join(dir, name), "an older program");
        expect(removeLeftovers(named, {}, disk({ program: named }))).toEqual([]);
        expect(readdirSync(dir).filter(f => f.includes(".old-")).sort()).toEqual([`dosya x (1)${MARK}.exe`, `dosya x 11${MARK}.exe`]);
    });

    it("does not mind a temp folder that is not there", () => {
        const gone = { temp: join(base, "gone") };
        expect(removeLeftovers(program, {}, disk(gone))).toEqual([]);
        replaceProgram(program, newFile, disk(gone));
        expect(inFolder(dir)).toEqual([`dosya.exe: ${NEW}`, `${ASIDE}: ${OLD}`]);
    });
});

describe("removing the program", () => {
    it("tries again while a virus scanner holds it", () => {
        expect(removeProgram(program, disk({ refused: [{ step: "^rename dosya.exe", code: "EPERM", times: 2 }] })).map(f => plain(f))).toEqual([join(temp, ASIDE)]);
        expect(readdirSync(dir)).toEqual([]);
    });

    it("works for a program that lies in the temp folder itself", () => {
        const left = removeProgram(program, disk({ temp: dir }));
        expect(left.map(f => plain(f))).toEqual([join(dir, ASIDE)]);
        expect(inFolder(dir)).toEqual([`${ASIDE}: ${OLD}`]);
    });

    it("is content when the program has gone already", () => {
        rmSync(program);
        rmSync(newFile);
        expect(removeProgram(program, disk({ program: base }))).toEqual([]);
    });
});
