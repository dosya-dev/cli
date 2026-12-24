/**
 * The rules Windows has for the file of a program that is running, put in
 * front of the real disk of the machine the tests run on. They were measured
 * on Windows with the built CLI:
 *
 *   rename it, or move it within its drive    allowed
 *   rename another file over it               EPERM
 *   copy over it                              EBUSY
 *   delete it, whatever it is called by now   EPERM
 *
 * Moving any file to another drive is EXDEV. All other files are as usual.
 *
 * A test calls `windowsRules` itself, or runs the whole CLI with `cliOnWindows`:
 * that preloads this file, and the process takes itself for `dosya.exe`.
 */
import { basename, dirname, join } from "path";

const fs: typeof import("fs") = require("fs");
/** As they were before anything here replaced them. */
const { copyFileSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, statSync, unlinkSync } = fs;

export interface Rules {
    /** The program the CLI runs as. */
    program: string;
    /** The temp folder. */
    temp: string;
    /** Other files that something runs from. */
    alsoRunning?: string[];
    /** The temp folder is on another drive than everything else. */
    tempOnOtherDrive?: boolean;
    /**
     * What missing rights or a virus scanner refuse on top. `step` is a pattern
     * for a line as `steps` has them; without `times` it is refused every time.
     */
    refused?: { step: string; code: string; times?: number }[];
    /** The process is killed once it has made this many changes to the disk. */
    killedAfter?: number;
    /** Leave the rules of Windows out: the same machine, but Linux. */
    linux?: boolean;
}

const TEXT: Record<string, string> = {
    EPERM: "operation not permitted", EACCES: "permission denied", EBUSY: "resource busy or locked",
    ENOENT: "no such file or directory", EXDEV: "cross-device link not permitted",
};

/** A name without its random part: "dosya.old-*.exe", "dosya.exe.*.tmp". */
export const plain = (name: string) => name.replace(/\.old-[0-9a-f]{16}(?=\.)/, ".old-*").replace(/\.\d+\.tmp$/, ".*.tmp");

export function windowsRules(rules: Rules, kill: () => void = () => {}) {
    const inode = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.ino;
    const inUse = new Set(rules.linux ? [] : [rules.program, ...(rules.alsoRunning ?? [])].map(f => statSync(f).ino));
    const runs = (path: string) => inUse.has(inode(path) ?? -1);
    const inTemp = (path: string) => dirname(path) === rules.temp;
    const refused = (rules.refused ?? []).map(r => ({ code: r.code, step: new RegExp(r.step), times: r.times ?? Infinity }));
    const written = new Map<number, string>();
    /** Every change made to the disk, as "rename dosya.exe -> temp/dosya.old-*.exe". */
    const steps: string[] = [];
    let dead = false;

    /** Make one change, unless the rules or `refused` have something against it. */
    function change<T>(syscall: string, paths: string[], against: string | false, make: () => T): T {
        if (dead) throw new Error("the process is no longer there");
        const step = `${syscall} ${paths.map(p => (inTemp(p) ? "temp/" : "") + plain(basename(p))).join(" -> ")}`;
        const refusal = refused.find(r => r.times > 0 && r.step.test(step));
        if (refusal) refusal.times--;
        const code = refusal?.code ?? against;
        if (code) throw Object.assign(new Error(`${code}: ${TEXT[code]}, ${syscall} ${paths.map(p => `'${p}'`).join(" -> ")}`), { code, syscall });
        const result = make();
        steps.push(step);
        if (steps.length === rules.killedAfter) {
            dead = true;
            kill();
            throw new Error("the process was killed");
        }
        return result;
    }

    return {
        steps,
        rename: (from: string, to: string) => change("rename", [from, to],
            rules.tempOnOtherDrive && inTemp(from) !== inTemp(to) ? "EXDEV" : runs(to) && inode(from) !== inode(to) && "EPERM", () => renameSync(from, to)),
        remove: (path: string) => change("unlink", [path], runs(path) && "EPERM", () => unlinkSync(path)),
        copy: (from: string, to: string) => change("copyfile", [from, to], runs(to) && "EBUSY", () => copyFileSync(from, to)),
        open: (path: string, flags: string, mode?: number) => change("open", [path], runs(path) && "EBUSY", () => {
            const fd = openSync(path, flags, mode);
            written.set(fd, path);
            return fd;
        }),
        flush: (fd: number) => change("fsync", [written.get(fd) ?? ""], false, () => fsyncSync(fd)),
        /** rmSync with `force`, which says nothing about a file that is not there. */
        removeIfThere: (path: string) => { if (inode(path)) change("unlink", [path], runs(path) && "EPERM", () => unlinkSync(path)); },
    };
}

const ENV = "FAKE_WINDOWS";

/** Run the CLI as the program `rules.program` on Windows. `steps` are the changes it made to the disk. */
export async function cliOnWindows(rules: Rules, args: string[], env: Record<string, string>, cwd: string) {
    const log = join(cwd, "steps.txt");
    fs.writeFileSync(log, "");
    const index = join(import.meta.dir, "..", "..", "src", "index.ts");
    const child = Bun.spawn([process.execPath, "--preload", import.meta.path, index, ...args], {
        cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH ?? "", HOME: cwd, TMPDIR: rules.temp, TEMP: rules.temp, ...env, [ENV]: JSON.stringify({ rules, log }) },
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode, steps: fs.readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

if (process.env[ENV]) {
    const { rules, log } = JSON.parse(process.env[ENV]) as { rules: Rules; log: string };
    delete process.env[ENV];
    const note = () => fs.writeFileSync(log, windows.steps.join("\n"));
    const windows = windowsRules(rules, () => { note(); process.kill(process.pid, "SIGKILL"); });
    const noted = <A extends unknown[], R>(make: (...args: A) => R) => (...args: A): R => {
        const result = make(...args);
        note();
        return result;
    };
    const open = noted(windows.open), removeIfThere = noted(windows.removeIfThere);
    Object.assign(fs, {
        renameSync: noted(windows.rename), unlinkSync: noted(windows.remove), copyFileSync: noted(windows.copy), fsyncSync: noted(windows.flush),
        openSync: (path: string, flags: string, mode?: number) => (/^[wa]/.test(flags) ? open : openSync)(path, flags, mode),
        rmSync: (path: string, how?: import("fs").RmOptions) => how?.force && !how.recursive ? removeIfThere(path) : rmSync(path, how),
    });
    Object.assign(Bun, { sleepSync: () => {} }); // what the CLI waits for is over at once
    for (const [name, value] of Object.entries({ platform: rules.linux ? "linux" : "win32", arch: "x64", execPath: rules.program })) {
        Object.defineProperty(process, name, { value });
    }
}
