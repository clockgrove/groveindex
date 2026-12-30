import assert from "node:assert/strict";
import { test } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { connect } from "@lancedb/lancedb";
import { FRAGMENT_ROWS, mergeFiles } from "../../src/lance-store/compact.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("background compaction makes progress past an oversized first task", async (t) => {
  const dir = await tempDir("oversized-merge");
  cleanupLast(t, dir);
  const db = await connect(dir);
  t.after(() => db.close());
  const table = await db.createTable(
    "documents",
    Array.from({ length: 20_000 }, (_, id) => ({ id, size: 0 })),
  );
  t.after(() => table.close());
  assert.equal((await table.stats()).fragmentStats.numFragments, 1);

  // Replacing over a tenth makes the original fragment a candidate with
  // more live rows than the background budget.
  for (let i = 0; i < 3000; i += 100)
    await table.update({ where: `id >= ${i} AND id < ${i + 100}`, values: { size: 1 } });
  const before = await table.stats();
  assert.ok(before.fragmentStats.lengths.max > 2 * FRAGMENT_ROWS);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  const turn = { held: tryLock(dir, "upkeep"), did: [] };
  try {
    assert.equal(await store["splitLarge"](turn, "documents", table), true);
  } finally {
    turn.held?.release();
  }
  assert.equal((await table.stats()).fragmentStats.lengths.max, FRAGMENT_ROWS);
  const optimize = table.optimize.bind(table);
  t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
    assert.equal(options?.compactionOptions?.maxSourceRows, 3 * FRAGMENT_ROWS);
    return optimize(options);
  });
  const result = await mergeFiles(table, 0, true);
  assert.equal(result.merged, true);
  const after = await table.stats();
  assert.ok(after.fragmentStats.numFragments < before.fragmentStats.numFragments);
  assert.ok(after.fragmentStats.lengths.max <= FRAGMENT_ROWS);
  assert.equal(await table.countRows(), 20_000);
  assert.equal(await table.countRows("size = 1"), 3000);
});
