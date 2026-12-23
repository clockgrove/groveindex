/** What a server that is killed again and again must still hold: every write it answered. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";
import { GroveIndexError } from "../../src/errors.ts";

/** One word per version, so that a search shows which one is there. */
export const word = (id: string, version: number) => `${id.replace("-", "")}version${version}`;
/** A document of some passages. */
export const note = (id: string, version: number, parts = 3) => ({
  id,
  metadata: { version },
  markdown: Array.from({ length: parts }, (_, i) => i + 1)
    .map((n) => `# Part ${n}\n\n${word(id, version)} lantern ${n}.`)
    .join("\n\n"),
});

/** What each document is known to hold (0 when it is gone), and what a write without an answer asked for. */
export class Expected {
  readonly known = new Map<string, number>();
  readonly asked = new Map<string, Set<number>>();
  readonly jobs = new Map<string, string[]>();
  /**
   * What was written without an answer since the last answered write. The next writer finishes what a
   * killed one had begun, so a search can show such a write only after another one is answered.
   */
  private readonly open = new Set<string>();

  async write(ids: string[], version: number, run: () => Promise<unknown>) {
    for (const id of ids) {
      const asked = this.asked.get(id) ?? new Set();
      this.asked.set(id, asked.add(version));
      this.open.add(id);
    }
    await run();
    this.open.clear();
    for (const id of ids) {
      this.known.set(id, version);
      this.asked.delete(id);
    }
  }

  async check(remote: GroveIndexClient) {
    for (const [job, ids] of this.jobs) {
      let status = await remote.job(job);
      while (status.outcome === "running") {
        await sleep(100);
        status = await remote.job(job);
      }
      assert.deepEqual([status.outcome, status.committed], ["committed", ids.length]);
      for (const id of ids) this.known.set(id, 1);
    }
    this.jobs.clear();
    const { documents } = await remote.list({ limit: 1000 });
    const there = new Set(documents.map(({ id }) => id));
    assert.equal(there.size, documents.length, "a document is listed twice");
    for (const id of new Set([...this.known.keys(), ...this.asked.keys()])) {
      const stored = await remote.get({ id });
      const version = Number((stored?.metadata as { version?: number } | undefined)?.version ?? 0);
      const allowed = [this.known.get(id) ?? 0, ...(this.asked.get(id) ?? [])];
      assert.ok(allowed.includes(version), `${id} holds ${version}, not one of ${allowed}`);
      // A job whose submission got no answer can still be running.
      if (id.startsWith("job-") && this.asked.has(id)) continue;
      assert.equal(there.has(id), version > 0, `${id} in the list`);
      for (const v of new Set([...allowed, version])) {
        if (!v) continue;
        const { hits } = await remote.find({ words: word(id, v), mode: "keyword" });
        const found = hits.filter((hit) => hit.id === id);
        assert.equal(found.length, v === version ? 1 : 0, `${id}: version ${v} of ${version}`);
      }
      this.known.set(id, version);
      if (!this.open.has(id)) this.asked.delete(id);
    }
  }
}

/** Sends a write until it is answered. A new server waits for the lease of the one before it. */
export async function untilUnlocked<T>(run: () => Promise<T>, stopped = () => false): Promise<T> {
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (stopped() || !(error instanceof GroveIndexError) || error.code !== "store_locked")
        throw error;
      await sleep(Math.min(Number(error.details?.retryAfterMs ?? 0) + 100, 5_000));
    }
  }
}
