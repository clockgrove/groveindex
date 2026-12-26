import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { FRAGMENT_ROWS, mergeFiles } from "../src/lance-store/compact.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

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
  assert.ok(20_000 - 3000 > 2 * FRAGMENT_ROWS);
  const before = await table.stats();
  const result = await mergeFiles(table, 0, true);
  assert.equal(result.merged, true);
  assert.ok((await table.stats()).fragmentStats.numFragments < before.fragmentStats.numFragments);
  assert.equal(await table.countRows(), 20_000);
  assert.equal(await table.countRows("size = 1"), 3000);
});
