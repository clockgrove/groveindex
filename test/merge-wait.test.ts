import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until } from "./helpers/until.ts";

test("a waiting save finishes before a retry merge lasting over 60 seconds", {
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
  let elapsed = 0;
  let saved: Promise<void> | undefined;

  t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
    if (options?.deleteUnverified) {
      // Queue the save while the exclusive cleanup still owns the step lock.
      const began = performance.now();
      saved = index.put({ id: "waiting", markdown: "Waiting" }).then((result) => {
        assert.deepEqual(result.writtenIds, ["waiting"]);
        assert.ok(performance.now() - began < 60_000);
      });
      await until(async () => ledger.waiting().length === 1);
    } else if (options?.compactionOptions?.targetRowsPerFragment !== 1) {
      if (++merges === 1) throw new Error("Retryable commit conflict for version 9");
      const began = performance.now();
      const result = await optimize(options);
      // A save arriving after cleanup must also finish while the merge is running.
      const [during] = await Promise.all([
        index.put({ id: "during", markdown: "During" }).then((result) => {
          assert.ok(performance.now() - began < 60_000);
          return result.writtenIds;
        }),
        sleep(61_000),
        saved,
      ]);
      assert.deepEqual(during, ["during"]);
      elapsed = performance.now() - began;

      return result;
    }
    return optimize(options);
  });
  await store.optimize();
  await saved;
  assert.equal(merges, 2);
  assert.ok(elapsed > store.lockTimeoutMs);
  assert.deepEqual((await index.list()).documents.map((d) => d.id).sort(), [
    "during",
    "first",
    "waiting",
  ]);
});
