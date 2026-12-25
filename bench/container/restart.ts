/**
 * Two measurements of a deployed server beside its speed: loading many short documents, and what a
 * restart costs. Everything is seen from outside, by the caller and in the bucket.
 */
import type { GroveIndexClient } from "../../src/client.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The time agreed for 10,000 short documents on the default size: 10 minutes. */
const AGREED_MS = 10 * 60_000;
const AGREED_DOCUMENTS = 10_000;

/** What is wrong with the time a load took, if anything. Fewer documents have no limit: the start weighs more there. */
export function tooSlow(documents: number, tookMs: number): string | undefined {
  const agreed = (AGREED_MS * documents) / AGREED_DOCUMENTS;
  if (documents < AGREED_DOCUMENTS || tookMs <= agreed) return undefined;
  const minutes = (ms: number) => (ms / 60_000).toFixed(1);
  return `The load of ${documents} documents took ${minutes(tookMs)} min, over the agreed ${minutes(agreed)}.`;
}

/** Loads short notes in jobs of 200, one job after the other. */
export async function load(
  client: GroveIndexClient,
  documents: number,
  log: (line: string) => void,
  machine: () => Promise<string>,
  limitMs = 100 * 60_000,
): Promise<{ line: string; tookMs: number }> {
  const start = Date.now();
  let loaded = 0;
  while (loaded < documents && Date.now() - start < limitMs) {
    const { job } = await client.submit({
      documents: Array.from({ length: Math.min(200, documents - loaded) }, (_, i) => ({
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
    loaded = Math.min(documents, loaded + 200);
    if (loaded % 1000 === 0)
      log(`Loaded ${loaded} after ${seconds(Date.now() - start)}. ${await machine()}.`);
  }
  const took = Date.now() - start;
  if (loaded < documents) throw new Error(`Only ${loaded} of ${documents} were loaded.`);
  return {
    line: `Load: ${documents} notes of one sentence in ${(took / 60_000).toFixed(1)} min, ${Math.round(took / loaded)} ms for each.`,
    tookMs: took,
  };
}

/** Asks until an answer comes, and gives when it came after `from`. */
async function first(from: number, ask: () => Promise<unknown>, limitMs = 15 * 60_000) {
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
  // An erasure that is still open goes on after a start, as it should.
  for (let looks = 0; (await client.status()).removal?.complete === false; looks++) {
    if (looks === 180) throw new Error("A removal is still open after 15 minutes.");
    await sleep(5_000);
  }
  const before = await o.files();
  const whole = before.reduce((sum, { bytes }) => sum + bytes, 0);
  const names = new Set(before.map(({ path }) => path));
  const from = Date.now();
  await o.kill();
  const [search, save] = await Promise.all([
    first(from, () => client.find({ words: "a short line", limit: 3 })),
    first(from, () =>
      client.put({ id: "bench-restart", markdown: "# Back\n\nA short line after a restart." }),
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
