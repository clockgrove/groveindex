import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { documentsTableName, LanceStore } from "../../src/lance-store.ts";
import type { Row } from "../../src/store.ts";
import { sha256Hex } from "../../src/source.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("LanceDB builds B-trees on first write and covers later writes", async () => {
  const dir = await tempDir("scalar");
  const embedders = [new ScriptedEmbedder()];
  const store = await LanceStore.open(dir, { embedders, fields: {} });
  const db = await connect(dir);
  const tables = new Map([
    [documentsTableName(embedders), ["tree", "key", "id", "uri", "path", "sha256", "_origin"]],
    ["vectors", ["embedder", "sha256"]],
  ]);
  try {
    for (const n of [1, 2]) {
      const sha256 = String(n);
      const path = `path'${n}`;
      const source = { tree: "t", path, origin: `origin${n}`, version: "1", sha256, meta: "" };
      const part: Row = {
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
      };
      // One save: the document's row is trained with its part.
      await store.batch(async () => {
        await store.upsert([part]);
        await store.putSources([source]);
      });
      await store.cacheVectors("e", [{ sha256, view: "", vec: Float32Array.of(n) }]);
      if (n === 2) await store.optimize();
      for (const [name, columns] of tables) {
        const table = await db.openTable(name);
        const indexes = await table.listIndices();
        for (const column of columns) {
          const index = indexes.find((i) => i.columns[0] === column);
          assert.ok(index, `${name}.${column}`);
          const stats = await table.indexStats(index.name);
          assert.equal(stats?.indexType.toLowerCase(), "btree");
          // A document is one row beside its one part. The upkeep takes the rows into the index.
          const rows = name === "vectors" ? n : 2 * n;
          assert.equal(stats!.numIndexedRows + stats!.numUnindexedRows, rows, `${name}.${column}`);
          if (n === 2) assert.equal(stats?.numUnindexedRows, 0);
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

test("version-only sync keeps all source B-trees current", async (t) => {
  const dir = await tempDir("version-only");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  const db = await connect(dir);
  t.after(async () => {
    db.close();
    await index.close();
    await cleanup(dir);
  });
  const doc = {
    id: "a",
    uri: "doc:a",
    content: {
      sha256: "same",
      views: [
        { kind: "text" as const, view: "main", text: "unchanged", sha256: sha256Hex("unchanged") },
      ],
    },
  };
  assert.equal((await index.sync({ documents: [{ ...doc, version: "1" }] })).written, 1);
  assert.equal((await index.sync({ documents: [{ ...doc, version: "2" }] })).written, 0);
  assert.equal((await store.sourcesByPaths("default", ["a"]))[0]?.version, "2");
  // What the sync wrote is found before the upkeep, and the upkeep covers it.
  await store.optimize();
  const table = await db.openTable(documentsTableName([embedder]));
  try {
    const indexes = await table.listIndices();
    for (const column of ["tree", "_origin", "path"]) {
      const found = indexes.find((i) => i.columns[0] === column);
      assert.ok(found);
      const stats = await table.indexStats(found.name);
      assert.equal(stats?.numIndexedRows, await table.countRows());
      assert.equal(stats?.numUnindexedRows, 0);
    }
  } finally {
    table.close();
  }
});
