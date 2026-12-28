import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { FRAGMENT_ROWS } from "../../src/lance-store/compact.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { LocalIndex } from "../../src/local.ts";
import type { StoreSpec } from "../../src/open-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "./access.ts";
import { cleanupLast, tempDir } from "./fixture.ts";
import { within } from "./until.ts";

export async function patchDuringMerge(
  t: TestContext,
  copy?: Extract<StoreSpec, { dir: string }>["copy"],
) {
  const dir = await tempDir("patch-upkeep");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    store: { dir, copy },
    fields: { size: "number" },
    embedder: new ScriptedEmbedder(32),
  });
  const store = index.lanceStore!;
  if (copy) assert.equal(store.copy?.savedInCopy, true);
  const server = await startServer({ indexes: [index], keys, log: () => {} });
  const ready = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  t.after(async () => {
    go.resolve();
    await server.close();
    await index.close();
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  await index.put(
    ids.map((id) => ({ id, markdown: "A cobalt lantern " + id, fields: { size: 0 } })),
  );
  await store.idle();
  await store.optimize();

  // Put the documents' source rows in the last of six half-size fragments.
  // Rewriting all six would race the patch for those rows.
  const sources = await store.sources("default");
  assert.equal(sources.length, ids.length);
  for (let i = 0; i < 6; i++) {
    const rows = i === 5 ? sources : [];
    await store.putSources([
      ...rows,
      ...Array.from({ length: 4096 - rows.length }, (_, j) => ({
        ...sources[0]!,
        tree: "bulk",
        path: `${i}-${j}`,
      })),
    ]);
  }

  // Replace one eighth of every bulk fragment before the merge. Lance considers
  // all six for compaction even if the new rows have already been indexed.
  for (let i = 0; i < 6; i++)
    await store.putSources(
      Array.from({ length: 512 }, (_, j) => ({
        ...sources[0]!,
        tree: "bulk",
        path: `${i}-${j + 1}`,
      })),
    );

  const table = (await store["table"](store.layout.rowsName, "read"))!;
  // The high half of each row id names its fragment. Sample one unchanged
  // row per fragment, so a lost merge counts only once it actually commits.
  const fragments = async () => {
    const rows = await table
      .query()
      .where("tree = 'bulk' AND path IN ('0-0','1-0','2-0','3-0','4-0','5-0')")
      .select(["_rowid"])
      .toArray();
    assert.equal(rows.length, 6);
    return new Set(rows.map((row) => BigInt(row._rowid) >> 32n));
  };
  const before = await fragments();
  assert.equal(before.size, 6);
  const optimize = table.optimize.bind(table);
  const observe = t.mock.method(
    table,
    "optimize",
    async (options: Parameters<typeof optimize>[0]) => {
      if (options?.compactionOptions?.targetRowsPerFragment === 1) return optimize(options);
      assert.equal(options?.compactionOptions?.maxSourceRows, 3 * FRAGMENT_ROWS);
      observe.mock.restore();
      ready.resolve();
      await go.promise;
      return optimize(options);
    },
  );
  store.upkeepSoon();
  await within(ready.promise, "documents merge");
  // Start the native merge when the first HTTP patch reaches its documents commit.
  const merge = table.mergeInsert.bind(table);
  const commit = t.mock.method(table, "mergeInsert", (...args: Parameters<typeof merge>) => {
    commit.mock.restore();
    go.resolve();
    return merge(...args);
  });
  const patch = async (size: number) => {
    const result = await client.patch(ids, { size });
    assert.equal(result.patched, ids.length);
  };
  const first = patch(1);
  await Promise.race([go.promise, first]);
  const [search] = await Promise.all([client.find({ words: "lantern", limit: 1 }), first]);
  assert.equal(search.hits.length, 1);
  await patch(2);
  await within(store.idle(), "merged fragments");
  const after = await fragments();
  const count = [...before].filter((file) => !after.has(file)).length;
  assert.ok(after.size < before.size, "the upkeep merged files");
  assert.ok(count > 0 && count <= 4, `merged ${count} half-size fragments`);
  const { documents } = await client.list({ limit: 100 });
  assert.equal(documents.length, ids.length);
  for (const doc of documents) assert.equal(doc.fields?.size, 2);
}
