/**
 * Measurements of a deployed server beside its speed: loading many short documents, what a restart
 * costs, and how soon a stopped server answers. Everything is seen from outside, by the caller and in the bucket.
 */
import type { GroveIndexClient } from "../../src/client.ts";
import { stepsOf, still } from "./proof.ts";
import { type Save, saySlowest } from "./slow.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The time agreed for a load, and the one load it is agreed for: on the size the docs recommend. */
const AGREED = { documents: 10_000, size: "standard-2", image: "full", ms: 10 * 60_000 };

/** What is wrong with the time a load took, if anything. Any other load than the agreed one has no limit. */
export function tooSlow(
  load: { documents: number; size: string; image: string },
  tookMs: number,
): string | undefined {
  const agreed =
    load.documents === AGREED.documents && load.size === AGREED.size && load.image === AGREED.image;
  if (!agreed || tookMs <= AGREED.ms) return undefined;
  const minutes = (ms: number) => (ms / 60_000).toFixed(1);
  return `The load of ${load.documents} documents took ${minutes(tookMs)} min, over the agreed ${minutes(AGREED.ms)}.`;
}

/** The documents at the end of a load whose steps are told by themselves. */
const LAST = 1_000;

/**
 * Loads short notes in jobs of 200, one job after the other. With `server`, says from the server's
 * metrics where the time of the last 1,000 went, and from its log what ran beside the slowest jobs:
 * also when the load fails, with the job that did.
 */
export async function load(
  client: GroveIndexClient,
  documents: number,
  log: (line: string) => void,
  machine: () => Promise<string>,
  server?: {
    metrics: () => Promise<string>;
    /** The log's lines of upkeeps and slow publishes. */
    work: () => Promise<string>;
    /** How long no upkeep and no publish must have run before the metrics are read. */
    stillMs?: number;
    /** How many documents at the end; 1,000 when absent. */
    last?: number;
  },
  limitMs = 100 * 60_000,
): Promise<{ line: string; tookMs: number }> {
  const start = Date.now();
  let loaded = 0;
  const saves: Save[] = [];
  const last = Math.max(0, documents - (server?.last ?? LAST));
  let before: string | undefined;
  /** The job under way: its documents, and when it was sent. */
  let sent: { what: string; began: number } | undefined;
  const ended = (failed?: true) => {
    if (!sent) return;
    const at = Date.now();
    saves.push({ what: sent.what, at, ms: at - sent.began, ...(failed && { failed }) });
    sent = undefined;
  };
  /** The metrics once the work of the jobs is over: before that, neither its time nor its line is there. */
  const settled = (from: NonNullable<typeof server>) =>
    still(from.metrics, from.stillMs ?? 20_000, 15 * 60_000);
  const saySlow = async (from: NonNullable<typeof server>) => {
    log("\nThe slowest jobs, and what the server's log says ran beside each:\n");
    await saySlowest(saves, from.work, log);
  };
  try {
    while (loaded < documents && Date.now() - start < limitMs) {
      if (loaded === last) before = await server?.metrics();
      // A job ends where the last documents begin.
      const size = Math.min(200, (loaded < last ? last : documents) - loaded);
      sent = { what: `Documents ${loaded + 1} to ${loaded + size}`, began: Date.now() };
      const { job } = await client.submit({
        documents: Array.from({ length: size }, (_, i) => ({
          id: `short-${loaded + i}`,
          markdown: `# Note ${loaded + i}\n\nA short note about a lantern, number ${loaded + i}.`,
        })),
      });
      let status = await client.job(job);
      while (status.outcome === "running") {
        await sleep(500);
        status = await client.job(job);
      }
      if (status.outcome !== "committed") throw new Error(`A job ended ${status.outcome}.`);
      ended();
      loaded += size;
      if (Math.floor(loaded / 1000) > Math.floor((loaded - size) / 1000))
        log(`Loaded ${loaded} after ${seconds(Date.now() - start)}. ${await machine()}.`);
    }
    if (loaded < documents) throw new Error(`Only ${loaded} of ${documents} were loaded.`);
  } catch (error) {
    ended(true);
    if (server) {
      await settled(server).catch((why) => log(`The server's work was not waited for: ${why}`));
      await saySlow(server);
    }
    throw error;
  }
  const took = Date.now() - start;
  if (server) {
    const after = await settled(server);
    const told = documents - last;
    log(`\nWhere the time of the last ${told} documents went. The steps overlap:\n`);
    for (const line of stepsOf(before!, after, told)) log(line);
    await saySlow(server);
  }
  return {
    line: `Load: ${documents} notes of one sentence in ${(took / 60_000).toFixed(1)} min, ${Math.round(took / loaded)} ms for each.`,
    tookMs: took,
  };
}

/** How long the download of an index of this size may take: 10 MB a second is a slow one. */
export const downloadMs = (bytes: number) => bytes / 10_000;
/** How long a start may take that downloads an index of this size. */
export const startMs = (bytes: number) => 15 * 60_000 + downloadMs(bytes);

/** Asks until an answer comes, and gives when it came after `from`. */
async function first(from: number, ask: () => Promise<unknown>, limitMs: number) {
  for (;;) {
    const asked = Date.now();
    try {
      await ask();
      return Date.now() - from;
    } catch (error) {
      if (Date.now() - from > limitMs) throw error;
      await sleep(Math.max(0, 500 - (Date.now() - asked)));
    }
  }
}

/** Waits until no removal is open: an erasure goes on after a start, and slows what is timed there. */
export async function erased(client: Pick<GroveIndexClient, "status">): Promise<void> {
  for (let looks = 0; (await client.status()).removal?.complete === false; looks++) {
    if (looks === 180) throw new Error("A removal is still open after 15 minutes.");
    await sleep(5_000);
  }
}

/** Milliseconds, one of each per wake. */
export interface Wakes {
  /** From the server's end to the first search that is answered, with no other request before it. */
  cold: number[];
  /** From the server's end until `warm` has returned and `/readyz` answers 200. */
  ready: number[];
  /** The search right after that, by itself. */
  next: number[];
}

/**
 * Stops the server and times how it comes back on an empty disk, `wakes` times with a search as the
 * first request and as often with `warm`.
 */
export async function woken(o: {
  wakes: number;
  /** How long a start may take. */
  limitMs?: number;
  /** Ends the server's process. It is started again by itself. */
  kill: () => Promise<unknown>;
  /** One search, timed by the caller beside the server. Rejects while there is no answer. */
  find: () => Promise<number>;
  /** Returns once the server is warm and ready. */
  warm: () => Promise<unknown>;
  /** The age of the server's process, in seconds. */
  age: () => Promise<number>;
  /** The template waits up to a minute between two starts, which is not the server's own time. */
  restMs?: number;
}): Promise<Wakes> {
  const times: Wakes = { cold: [], ready: [], next: [] };
  const limitMs = o.limitMs ?? startMs(0);
  for (let wake = 0; wake < o.wakes; wake++)
    for (const warmed of [false, true]) {
      await sleep(o.restMs ?? 60_000);
      const from = Date.now();
      await o.kill();
      if (warmed) {
        times.ready.push(await first(from, o.warm, limitMs));
        times.next.push(await o.find());
      } else times.cold.push(await first(from, o.find, limitMs));
      const [age, since] = [await o.age(), (Date.now() - from) / 1000];
      // Whole seconds, so up to one more.
      if (!(age <= since + 1))
        throw new Error(`The server is ${age} s old, ${since} s after it was stopped.`);
    }
  return times;
}

/**
 * Kills the server, then searches and saves until each is answered. Then lists the bucket for a
 * while: a table's file that was not there before the kill was written again, but for the one save.
 * Gives the row's cells.
 */
export async function restarted(o: {
  /** Tries nothing again by itself. */
  client: GroveIndexClient;
  kill: () => Promise<unknown>;
  files: () => Promise<{ path: string; bytes: number }[]>;
  metrics: () => Promise<string>;
  /** How long the bucket is listed. */
  listMs: number;
}): Promise<string[]> {
  const { client } = o;
  await erased(client);
  const before = await o.files();
  const whole = before.reduce((sum, { bytes }) => sum + bytes, 0);
  const names = new Set(before.map(({ path }) => path));
  const limitMs = startMs(whole);
  const from = Date.now();
  await o.kill();
  const [search, save] = await Promise.all([
    first(from, () => client.find({ words: "a short line", limit: 3 }), limitMs),
    first(
      from,
      () =>
        client.put({ id: "bench-restart", markdown: "# Back\n\nA short line after a restart." }),
      limitMs,
    ),
  ]);
  const used = Number(/^process_cpu_seconds_total (\S+)$/m.exec(await o.metrics())?.[1]);
  const written = new Map<string, number>();
  for (const until = Date.now() + o.listMs; Date.now() < until; await sleep(10_000))
    for (const { path, bytes } of await o.files())
      if (!names.has(path) && path.includes(".lance/")) written.set(path, bytes);
  const again = [...written.values()].reduce((sum, bytes) => sum + bytes, 0);
  const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
  return [mb(whole), seconds(search), seconds(save), `${used.toFixed(1)} s`, mb(again)];
}
