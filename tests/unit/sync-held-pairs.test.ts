/**
 * The advice printed for held deletions names the pair. Without a name the
 * command lifted the guard for every pair: a second one, whose disk was only
 * not mounted, was emptied on dosya by following our own advice.
 */
import { it, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { runCli } from "../helpers";
import { startFakeSyncApi, type FakeSyncApi } from "../helpers/fake-sync-api";
import { serveFakeSyncApi, type ServedFakeSyncApi } from "../helpers/serve-fake-sync-api";
import { pairId } from "../../src/sync/config";

setDefaultTimeout(60_000);
let api: FakeSyncApi;
let server: ServedFakeSyncApi;
let base: string;
beforeAll(() => {
    api = startFakeSyncApi(); api.install(); server = serveFakeSyncApi(api);
    base = realpathSync(mkdtempSync(join(tmpdir(), "dosya-held-")));
});
afterAll(() => { server.stop(); api.stop(); rmSync(base, { recursive: true, force: true }); });

it("the printed command deletes in the pair it was printed for, and the dry run names the files", async () => {
    const dir = join(base, "xdg", "dosya", "sync");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(base, "run"));
    const names = ["Docs", "Disk"];
    const pairs = names.map(name => {
        const local = join(base, name);
        mkdirSync(local);
        for (let i = 0; i < 12; i++) writeFileSync(join(local, `${name}-${i}.txt`), `${name} ${i}`);
        const folder = api.addRemoteFolderPath(name);
        return { id: pairId(local, `ws_held:${folder}`), local, remoteWorkspaceId: "ws_held", remoteFolderId: folder, syncMode: "two-way", conflictStrategy: "last-write-wins", excludes: [], pollIntervalMs: 60_000 };
    });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ pairs }));
    const dosya = (...args: string[]) => runCli(args, { XDG_CONFIG_HOME: join(base, "xdg"), HOME: base, DOSYA_API_BASE: server.url, DOSYA_API_KEY: "dos_held" }, { cwd: join(base, "run") });
    const left = () => names.map(name => [...api.paths().keys()].filter(path => path.startsWith(`${name}/`)).length);

    expect((await dosya("sync", "run")).exitCode).toBe(0);
    expect(left()).toEqual([12, 12]);
    for (const pair of pairs) for (let i = 0; i < 9; i++) rmSync(join(pair.local, `${names[pairs.indexOf(pair)]}-${i}.txt`));

    const held = await dosya("sync", "run");
    expect(held.exitCode).toBe(6);
    expect(left()).toEqual([12, 12]);
    const commands = [...held.stderr.matchAll(/To see them: dosya (.+?)\. To apply them: dosya (.+?)\. /g)];
    expect(commands).toHaveLength(2);
    const [, see, apply] = commands.find(m => m[1]!.includes(pairs[0]!.id))!;

    const shown = await dosya(...see!.split(" "));
    for (let i = 0; i < 9; i++) expect(shown.stdout + shown.stderr).toContain(`Docs-${i}.txt`);
    expect(shown.stdout + shown.stderr).not.toContain("Disk-");
    expect(left()).toEqual([12, 12]);

    expect((await dosya(...apply!.split(" "))).exitCode).toBe(0);
    expect(left()).toEqual([3, 12]);
});
