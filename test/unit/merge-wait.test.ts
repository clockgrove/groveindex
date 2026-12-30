import assert from "node:assert/strict";
import { test } from "node:test";
import { tryLock } from "../../src/ledger-lock.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

test("a waiting save gets its turn before the locked explicit retry merge", {
  timeout: 180_000,
}, async (t) => {
  const dir = await tempDir("merge-wait");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  await index.put({ id: "first", markdown: "First" });
  await store.idle();
  await store.optimize();
  const ledger = await store.ledger(true);
  const table = (await store["table"](store.documentsTable, "read"))!;
  const optimize = table.optimize.bind(table);
  let merges = 0;
  let committed = false;
  let saved: Promise<void> | undefined;

  t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
    if (options?.deleteUnverified) {
      // Queue the save while the exclusive cleanup still owns the step lock.
      saved = index.put({ id: "waiting", markdown: "Waiting" }).then((result) => {
        assert.deepEqual(result.writtenIds, ["waiting"]);
        committed = true;
      });
      await until(async () => ledger.waiting().length === 1);
    } else if (options?.compactionOptions?.targetRowsPerFragment !== 1) {
      assert.equal(tryLock(dir, "step"), undefined);
      if (++merges === 1) throw new Error("Retryable commit conflict for version 9");
      assert.ok(committed || (await table.countRows("id = 'waiting'")));
    }
    return optimize(options);
  });
  await store.optimize();
  await saved;
  assert.equal(merges, 2);
  assert.ok(committed);
  assert.deepEqual((await index.list()).documents.map((d) => d.id).sort(), ["first", "waiting"]);
});
