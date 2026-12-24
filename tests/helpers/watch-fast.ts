/**
 * The real watch of one pair in a process of its own, with waits short enough
 * for a test: `bun run watch-fast.ts <pair as JSON> <waits as JSON>`.
 */
import { DosyaClient } from "../../src/client";
import { watchPair } from "../../src/sync/watch";

const [pair, wait] = process.argv.slice(2).map(arg => JSON.parse(arg));
await watchPair(new DosyaClient(process.env.DOSYA_API_BASE!, "dos_watch"), pair, false, wait);
