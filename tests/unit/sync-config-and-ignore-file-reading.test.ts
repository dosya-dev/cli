/**
 * The two files of sync that a person may edit: the list of pairs and
 * `.dosyaignore`.
 *
 * Windows tools put a byte order mark in front of the text they save, and
 * PowerShell's `>` writes UTF-16. A list of pairs edited with one of them did
 * not parse, so no sync ran at all, and an ignore file written that way
 * ignored nothing: what a person meant to keep private was uploaded. So it was
 * when the ignore file could not be read at all.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { DosyaClient } from "../../src/client";
import { EXIT } from "../../src/output";
import { loadDosyaIgnore, pairId } from "../../src/sync/config";
import { runCycle } from "../../src/sync/engine";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import type { SyncPair } from "../../src/sync/types";

// Some cases start the real CLI; on a loaded machine that alone can pass the 5 s default.
setDefaultTimeout(60_000);

const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const ENCODINGS: [string, (text: string) => Buffer][] = [
    ["UTF-8 with a mark", text => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")])],
    ["UTF-16, as PowerShell writes it", utf16le],
    ["UTF-16 big endian", text => utf16le(text).swap16()],
    ["UTF-8 without a mark", text => Buffer.from(text, "utf8")],
];

let base: string;
let root: string;
const savedXdg = process.env.XDG_CONFIG_HOME;
const configFile = () => join(base, "cfg", "dosya", "sync", "config.json");

function makePair(remoteFolderId: string | null = null): SyncPair {
    return {
        id: pairId(root, `ws_test:${remoteFolderId ?? ""}`), local: root, remoteWorkspaceId: "ws_test", remoteFolderId,
        syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 15000,
    };
}
/** What is on dosya after one run of the pair. */
async function uploaded(check: (cycle: Promise<unknown>) => unknown = c => c): Promise<string[]> {
    const api: FakeSyncApi = startFakeSyncApi();
    api.install();
    try {
        await check(runCycle(new DosyaClient(api.base, "dos_test"), makePair(), false, undefined, { retryPermanent: true }));
        return [...api.paths().keys()].sort();
    } finally {
        api.stop();
    }
}
const sync = (...args: string[]) =>
    runCli(["sync", ...args], { XDG_CONFIG_HOME: join(base, "cfg"), DOSYA_API_BASE: "http://127.0.0.1:1", DOSYA_API_KEY: "dos_test" });

beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dosya-bom-"));
    root = join(base, "Büro Ordner");
    mkdirSync(root);
    mkdirSync(join(configFile(), ".."), { recursive: true });
    process.env.XDG_CONFIG_HOME = join(base, "cfg");
});
afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
});

describe.each(ENCODINGS)("a list of pairs saved as %s", (_name, encode) => {
    it("is read as normal", async () => {
        const [a, b] = [makePair(), makePair("fld_1")];
        writeFileSync(configFile(), encode(JSON.stringify({ pairs: [a, b] }, null, 2).replaceAll("\n", "\r\n")));

        const listed = await sync("list", "--json");
        expect(`${listed.exitCode} ${listed.stderr}`).toBe("0 ");
        expect(JSON.parse(listed.stdout).pairs.map((p: SyncPair) => [p.id, p.local])).toEqual([[a.id, root], [b.id, root]]);
    });

    it("keeps its other pairs when one is removed", async () => {
        const [a, b] = [makePair(), makePair("fld_1")];
        writeFileSync(configFile(), encode(JSON.stringify({ pairs: [a, b] })));

        const removed = await sync("remove", a.id, "--force");
        expect(`${removed.exitCode} ${removed.stderr}`).toStartWith("0 ");
        expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ pairs: [b] });
    });

    it("is still refused, and left alone, when it is damaged", async () => {
        const damaged = encode(`{"pairs": [${JSON.stringify(makePair())}`);
        writeFileSync(configFile(), damaged);

        const listed = await sync("list");
        expect(listed.exitCode).toBe(EXIT.USAGE);
        expect(listed.stderr).toContain("Cannot read your sync pairs");
        expect(readFileSync(configFile()).equals(damaged)).toBe(true);
    });

    it("means no pairs when nothing else is in it", async () => {
        writeFileSync(configFile(), encode("\r\n"));
        const listed = await sync("list", "--json");
        expect(`${listed.exitCode} ${listed.stderr}`).toBe("0 ");
        expect(JSON.parse(listed.stdout)).toEqual({ pairs: [] });
    });
});

describe.each(ENCODINGS)("an ignore file saved as %s", (_name, encode) => {
    it("gives the same patterns", () => {
        const ignore = (text: string) => { writeFileSync(join(root, ".dosyaignore"), encode(text)); return loadDosyaIgnore(root); };
        expect(ignore("secret.txt\r\n\r\n# a note\r\nGehälter/2026\r\n📷 roh\r\n")).toEqual(["secret.txt", "Gehälter/2026", "📷 roh"]);
        expect(ignore("# a note first\nbuild/")).toEqual(["build/"]);
        expect(ignore("")).toEqual([]);
    });

    it("keeps the file it names off dosya", async () => {
        writeFileSync(join(root, ".dosyaignore"), encode("secret.txt\r\n"));
        writeFileSync(join(root, "secret.txt"), "mine only");
        writeFileSync(join(root, "shared.txt"), "for everyone");
        expect(await uploaded()).toEqual(["shared.txt"]);
    });
});

describe("an ignore file that cannot be read", () => {
    const ignoreFile = () => join(root, ".dosyaignore");
    const stops = (cycle: Promise<unknown>) => expect(cycle).rejects.toThrow(`the ignore file ${ignoreFile()} cannot be read`);

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("stops the run before anything it names is sent", async () => {
        writeFileSync(ignoreFile(), "secret.txt\n");
        writeFileSync(join(root, "secret.txt"), "mine only");
        writeFileSync(join(root, "shared.txt"), "for everyone");
        chmodSync(ignoreFile(), 0o000);
        expect(await uploaded(stops)).toEqual([]);
        chmodSync(ignoreFile(), 0o644);
        expect(await uploaded()).toEqual(["shared.txt"]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is not blamed when the folder itself cannot be read", async () => {
        writeFileSync(join(root, "shared.txt"), "for everyone");
        for (const mode of [0o000, 0o444, 0o111]) {
            chmodSync(root, mode);
            try {
                expect(loadDosyaIgnore(root)).toEqual([]);
                if (mode !== 0o444) expect(await uploaded(cycle => expect(cycle).rejects.toThrow(`the local folder ${root} cannot be read`))).toEqual([]);
                else expect(await uploaded()).toEqual([]);
            } finally {
                chmodSync(root, 0o755);
            }
        }
    });

    it.skipIf(process.platform === "win32")("stops the run after any other error, one of a network drive for example", () => {
        // Such an error cannot be made here. A link to itself fails like it: no answer, and no refusal either.
        const loop = join(root, "loop");
        symlinkSync(loop, loop);
        expect(() => loadDosyaIgnore(loop)).toThrow("so it is not known which files to leave out");
    });

    it.skipIf(process.platform === "win32")("stops the run when it is a link to a drive that is not connected", async () => {
        symlinkSync(join(base, "drive", "ignore.txt"), ignoreFile());
        writeFileSync(join(root, "secret.txt"), "mine only");
        expect(await uploaded(stops)).toEqual([]);
        mkdirSync(join(base, "drive"));
        writeFileSync(join(base, "drive", "ignore.txt"), "secret.txt\n");
        writeFileSync(join(root, "shared.txt"), "for everyone");
        expect(await uploaded()).toEqual(["shared.txt"]);
    });

    it("the same when something else has its name", async () => {
        mkdirSync(ignoreFile());
        writeFileSync(join(root, "shared.txt"), "for everyone");
        expect(await uploaded(stops)).toEqual([]);
    });

    it("no ignore file means that nothing is ignored", async () => {
        writeFileSync(join(root, "shared.txt"), "for everyone");
        expect(await uploaded()).toEqual(["shared.txt"]);
        // A root that is not there, or not a folder, gets its own message.
        rmSync(root, { recursive: true });
        await uploaded(cycle => expect(cycle).rejects.toThrow("does not exist"));
        writeFileSync(root, "a file now");
        await uploaded(cycle => expect(cycle).rejects.toThrow("is not a folder"));
    });
});
