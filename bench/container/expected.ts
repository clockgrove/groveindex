/** What a server that is killed again and again must still hold: every write it answered. */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";
import type { FilterTerm } from "../../src/store.ts";
import { GroveIndexError } from "../../src/errors.ts";

/** One word per version, so that a search shows which one is there. */
export const word = (id: string, version: number) => `${id.replace("-", "")}version${version}`;
/** A document of some passages. Those past the third are the same in every document. */
export const note = (id: string, version: number, parts = 3) => ({
  id,
  metadata: { version },
  markdown: Array.from({ length: parts }, (_, i) => i + 1)
    .map((n) => `# Part ${n}\n\n${n > 3 ? "A" : word(id, version)} lantern ${n}.`)
    .join("\n\n"),
});

/** The value that a patch gives the field `group` of a version. */
const group = (version: number) => `patched${version}`;

/**
 * What each document is known to hold, and what the writes without an answer asked for since, in
 * their order: a version, with a half added once its field is patched, or 0 when it is gone. The
 * next server finishes what a killed one had begun beside the writes it answers itself. So such a
 * write can show at any time, until it is seen or a newer write of its document is answered.
 */
export class Expected {
  readonly known = new Map<string, number>();
  readonly asked = new Map<string, Set<number>>();
  readonly jobs = new Map<string, string[]>();

  async write(ids: string[], version: number, run: () => Promise<unknown>) {
    for (const id of ids) {
      const asked = this.asked.get(id) ?? new Set();
      this.asked.set(id, asked.add(version));
    }
    await run();
    for (const id of ids) {
      this.known.set(id, version);
      this.asked.delete(id);
    }
  }

  /** Patches the declared field `group` of documents that are known to hold this version. */
  patch(ids: string[], version: number, run: (fields: { group: string }) => Promise<unknown>) {
    return this.write(ids, version + 0.5, () => run({ group: group(version) }));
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
    const listed = async () => {
      const { documents } = await remote.list({ limit: 1000 });
      const there = new Set(documents.map(({ id }) => id));
      assert.equal(there.size, documents.length, "a document is listed twice");
      return there;
    };
    const there = await listed();
    const listAgain = async () => {
      const now = await listed();
      for (const other of this.asked.keys()) {
        if (now.has(other)) there.add(other);
        else there.delete(other);
      }
    };
    const checkOne = async (id: string, again = true): Promise<void> => {
      const stored = await remote.get({ id });
      const version = Number((stored?.metadata as { version?: number } | undefined)?.version ?? 0);
      const value = stored?.fields.group;
      if (value !== undefined)
        assert.equal(value, group(version), `${id}: the field of ${version}`);
      const held = value === undefined ? version : version + 0.5;
      const allowed = [this.known.get(id) ?? 0, ...(this.asked.get(id) ?? [])];
      assert.ok(allowed.includes(held), `${id} holds ${held}, not one of ${allowed}`);
      // A job whose submission got no answer can still be running.
      if (id.startsWith("job-") && this.asked.has(id)) return;
      if (there.has(id) !== version > 0) {
        // The new server can finish a write without an answer between the list and this read.
        assert.ok(again && this.asked.has(id), `${id} in the list`);
        await listAgain();
        return checkOne(id, false);
      }
      const finds = async (v: number, filter?: FilterTerm[]) => {
        const { hits } = await remote.find({ words: word(id, v), mode: "keyword", filter });
        return hits.filter((hit) => hit.id === id).length;
      };
      try {
        for (const state of new Set([...allowed, held])) {
          if (!state) continue;
          const v = Math.floor(state);
          assert.equal(await finds(v), v === version ? 1 : 0, `${id}: version ${v} of ${version}`);
          if (state === v) continue;
          // One passage left with the old value, or given the new one alone, would show here.
          const by = (op: "=" | "!=") => finds(v, [{ field: "group", op, value: group(v) }]);
          const holds = [await by("="), await by("!=")];
          const wanted = [state === held ? 1 : 0, v === version && state !== held ? 1 : 0];
          assert.deepEqual(holds, wanted, `${id}: the patch of ${v}, of ${held}`);
        }
      } catch (error) {
        // The new server can finish a write without an answer between the read and a search.
        if (!again || !this.asked.has(id)) throw error;
        await listAgain();
        return checkOne(id, false);
      }
      if (held === this.known.get(id)) return;
      this.known.set(id, held);
      // It is there, so nothing from before it comes any more.
      const asked = [...(this.asked.get(id) ?? [])];
      const later = asked.slice(asked.indexOf(held) + 1);
      if (later.length) this.asked.set(id, new Set(later));
      else this.asked.delete(id);
    };
    const ids = [...new Set([...this.known.keys(), ...this.asked.keys()])];
    for (let i = 0; i < ids.length; i += 8)
      await Promise.all(ids.slice(i, i + 8).map((id) => checkOne(id)));
  }
}

/** Sends a write until it is answered. A new server waits its turn after the one before it. */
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
