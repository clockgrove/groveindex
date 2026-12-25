import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";

export const note = (id: string, word = id) => ({
  id,
  markdown: `${word} is a note about a lantern`,
});

/** Runs every kind of work at once, and gives a check that an index holds what was answered. */
export async function mixed(index: LocalIndex, store: LanceStore, rounds: number) {
  /** The word that finds each document, and its group. */
  const live = new Map<string, { word: string; group?: string }>();
  await index.put(
    Array.from({ length: 3 * rounds }, (_, i) => {
      live.set(`old${i}`, { word: `old${i}` });
      return note(`old${i}`);
    }),
  );
  let writing = true;
  const writer = async (own: number) => {
    for (let round = 0; round < rounds; round++) {
      const [id, old] = [`new${own}x${round}`, `old${own * rounds + round}`];
      await index.put(note(id));
      await index.put(note(id, `${id}again`));
      live.set(id, { word: `${id}again` });
      await index.patch(id, { group: `group${own}` });
      live.get(id)!.group = `group${own}`;
      await index.remove(old);
      live.delete(old);
    }
  };
  const beside = async (work: () => Promise<unknown>) => {
    while (writing) {
      await work();
      await sleep(10);
    }
  };
  await Promise.all([
    Promise.all([0, 1, 2].map(writer)).finally(() => {
      writing = false;
    }),
    beside(() => index.find({ words: "a note about a lantern" })),
    beside(() => store.erase({ now: true })),
    beside(async () => store.upkeepSoon()),
  ]);
  return async (index: LocalIndex, dir: string) => {
    // Another program reads every file that the newest versions name.
    const db = await (await import("@lancedb/lancedb")).connect(dir);
    for (const name of await db.tableNames()) await (await db.openTable(name)).query().toArray();
    const { documents } = await index.list({ limit: 1000 });
    assert.deepEqual(documents.map(({ id }) => id).sort(), [...live.keys()].sort());
    for (const [id, { word, group }] of live) {
      const { hits } = await index.find({ words: word, mode: "keyword", limit: 1 });
      assert.equal(hits[0]?.id, id);
      assert.equal((await index.get({ id }))?.fields.group, group);
    }
  };
}
