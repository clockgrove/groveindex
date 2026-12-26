import assert from "node:assert/strict";
import type { TestContext } from "node:test";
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

  const table = (await store["table"](store.layout.rowsName, "read"))!;
  const optimize = table.optimize.bind(table);
  const merged = Promise.withResolvers<ReturnType<typeof optimize>>();
  const observe = t.mock.method(
    table,
    "optimize",
    async (options: Parameters<typeof optimize>[0]) => {
      if (options?.compactionOptions?.targetRowsPerFragment === 1) return optimize(options);
      observe.mock.restore();
      ready.resolve();
      await go.promise;
      const result = optimize(options);
      merged.resolve(result);
      return result;
    },
  );
  // The patch and search must finish even if the merge loses its commit.
  merged.promise.catch(() => {});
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
  const { compaction } = await within(merged.promise, "merged fragments");
  const count = compaction.fragmentsRemoved;
  assert.ok(count > 0 && count <= 4, `merged ${count} half-size fragments`);
  const { documents } = await client.list({ limit: 100 });
  assert.equal(documents.length, ids.length);
  for (const doc of documents) assert.equal(doc.fields?.size, 2);
}
