import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore, rowsTableName, sourcesTableName } from "../src/lance-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("LanceDB builds B-trees on first write and covers later writes", async () => {
  const dir = await tempDir("scalar");
  const embedders = [new ScriptedEmbedder()];
  const store = await LanceStore.open(dir, { embedders, fields: {} });
  const db = await connect(dir);
  const tables = new Map([
    [rowsTableName(embedders, {}), ["tree", "key", "id", "uri", "path", "sha256"]],
    [sourcesTableName(embedders, {}), ["tree", "path", "origin"]],
    ["vectors", ["embedder", "sha256"]],
    ["jobs", ["embedder", "sha256"]],
  ]);
  try {
    for (const n of [1, 2]) {
      const sha256 = String(n);
      const path = `path'${n}`;
      const source = { tree: "t", path, origin: `origin${n}`, version: "1", sha256, meta: "" };
      await store.upsert([
        {
          tree: "t",
          path,
          id: path,
          key: path,
          uri: path,
          sha256,
          view: "",
          viewKind: "text",
          text: path,
          fields: {},
          vectors: {},
        },
      ]);
      await store.putSources([source]);
      await store.cacheVectors("e", [{ sha256, view: "", vec: Float32Array.of(n) }]);
      await store.recordJobs("e", [{ sha256, view: "", job: path }]);
      if (n === 2) await store.optimize();
      for (const [name, columns] of tables) {
        const table = await db.openTable(name);
        const indexes = await table.listIndices();
        for (const column of columns) {
          const index = indexes.find((i) => i.columns[0] === column);
          assert.ok(index, `${name}.${column}`);
          const stats = await table.indexStats(index.name);
          assert.equal(stats?.indexType.toLowerCase(), "btree");
          assert.equal(stats?.numIndexedRows, n);
          assert.equal(stats?.numUnindexedRows, 0);
        }
        table.close();
      }
      assert.deepEqual(await store.sourcesByPaths("t", [path]), [source]);
      const pages: string[][] = [];
      for await (const page of store.sourcePaths("t", source.origin)) pages.push(page);
      assert.deepEqual(pages, [[path]]);
    }
  } finally {
    db.close();
    store.close();
    await cleanup(dir);
  }
});
