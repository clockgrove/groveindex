/**
 * Searches and saves in loops while a server is updated. Every search must find the document that
 * is always there, every save must be readable once it is answered, and nothing is sent twice. The
 * client passed in must have `retries: 0`.
 */
import assert from "node:assert/strict";
import type { GroveIndexClient } from "../src/client.ts";
import { waitForJob } from "../src/portable.ts";

const STEADY = "steady";
const JOB_DOCUMENTS = 200;

export async function startTraffic(client: GroveIndexClient) {
  const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });
  await client.put({ id: STEADY, markdown: "A lighthouse on the far shore." });
  const began = Date.now();
  const saved = [STEADY];
  const jobs: string[] = [];
  let searches = 0;
  let longestSearchMs = 0;
  let longestSaveMs = 0;
  let going = true;
  const loop = async (once: () => Promise<number>, waited: (ms: number) => void) => {
    while (going) waited(await once());
  };
  const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
    const at = performance.now();
    return [await work(), performance.now() - at];
  };
  const search = () =>
    loop(
      async () => {
        const [{ hits }, ms] = await timed(() => client.find({ words: "lighthouse shore" }));
        assert.equal(hits[0]?.id, STEADY);
        searches++;
        return ms;
      },
      (ms) => {
        longestSearchMs = Math.max(longestSearchMs, ms);
      },
    );
  const save = () =>
    loop(
      async () => {
        const id = `save-${began}-${saved.length}`;
        const [, ms] = await timed(() => client.put(note(id)));
        saved.push(id);
        assert.equal((await client.get({ id }))?.id, id, `${id} was answered`);
        return ms;
      },
      (ms) => {
        longestSaveMs = Math.max(longestSaveMs, ms);
      },
    );
  const loops = Promise.all([search(), search(), save()]).finally(() => {
    going = false;
  });
  // Reported by `stop`, or by `check` while the loops should still run.
  loops.catch(() => {});

  return {
    counts: () => ({ searches, saves: saved.length - 1 }),
    /** Queues a job, so that a server has a step to finish. */
    async queueJob() {
      const ids = Array.from(
        { length: JOB_DOCUMENTS },
        (_, i) => `job-${began}-${jobs.length}-${i}`,
      );
      jobs.push((await client.submit({ documents: ids.map(note) })).job);
      saved.push(...ids);
    },
    /** Ends the loops, and fails when a request failed or an answered save is not there. */
    async stop() {
      going = false;
      await loops;
      for (const job of jobs) {
        const { outcome, committed } = await waitForJob(client, job);
        assert.deepEqual([outcome, committed], ["committed", JOB_DOCUMENTS]);
      }
      const held = new Set<string>();
      for (let offset: number | undefined; ; ) {
        const page = await client.list({ limit: 1000, offset });
        for (const { id } of page.documents) held.add(id);
        if (page.nextOffset === undefined) break;
        offset = page.nextOffset;
      }
      assert.deepEqual(
        saved.filter((id) => !held.has(id)),
        [],
        "answered saves that are lost",
      );
      return (
        `${searches} searches, none failed, the longest took ${Math.round(longestSearchMs)} ms; ` +
        `${saved.length} documents saved, none lost, the longest save took ${Math.round(longestSaveMs)} ms`
      );
    },
  };
}
