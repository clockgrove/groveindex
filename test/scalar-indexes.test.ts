import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore, rowsTableName, sourcesTableName } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("LanceDB builds B-trees on first write, and covers later rows once many wait", async () => {
  const dir = await tempDir("scalar");
  const embedders = [new ScriptedEmbedder()];
  const store = await LanceStore.open(dir, { embedders, fields: {} });
  const db = await connect(dir);
  const tables = new Map([
    [rowsTableName(embedders), ["tree", "key", "id", "uri", "path", "sha256"]],
    [sourcesTableName(embedders), ["tree", "path", "origin"]],
    ["vectors", ["embedder", "sha256"]],
    ["jobs", ["embedder", "sha256"]],
  ]);
  try {
    const write = async (from: number, to: number) => {
      const names = Array.from({ length: to - from }, (_, i) => `path'${from + i}`);
      await store.upsert(
        names.map((path) => ({
          ...{ tree: "t", path, id: path, key: path, uri: path, sha256: path },
          ...{ view: "", viewKind: "text", text: path, fields: {}, vectors: {} },
        })),
      );
      await store.putSources(names.map(source));
      const cached = names.map((sha256) => ({ sha256, view: "" }));
      await store.cacheVectors(
        "e",
        cached.map((c) => ({ ...c, vec: Float32Array.of(1) })),
      );
      await store.recordJobs(
        "e",
        cached.map((c) => ({ ...c, job: c.sha256 })),
      );
      await store.optimize();
    };
    const source = (path: string) => ({
      ...{ tree: "t", path, origin: `origin ${path}`, version: "1", sha256: path, meta: "" },
    });
    // The rows written, and how many of them the indexes cover afterwards.
    for (const [from, to, covered] of [
      [0, 1, 1],
      [1, 2, 1],
      [2, 1_100, 1_100],
    ] as const) {
      await write(from, to);
      for (const [name, columns] of tables) {
        const table = await db.openTable(name);
        const indexes = await table.listIndices();
        for (const column of columns) {
          const index = indexes.find((i) => i.columns[0] === column);
          assert.ok(index, `${name}.${column}`);
          const stats = await table.indexStats(index.name);
          assert.equal(stats?.indexType.toLowerCase(), "btree");
          assert.equal(stats?.numIndexedRows, covered, `${name}.${column}`);
          assert.equal(stats?.numUnindexedRows, to - covered);
        }
        table.close();
      }
      const last = source(`path'${to - 1}`);
      assert.deepEqual(await store.sourcesByPaths("t", [last.path]), [last]);
      const pages: string[][] = [];
      for await (const page of store.sourcePaths("t", last.origin)) pages.push(page);
      assert.deepEqual(pages, [[last.path]]);
    }
  } finally {
    db.close();
    store.close();
    await cleanup(dir);
  }
});

test("a sync that changes only a version records it", async (t) => {
  const dir = await tempDir("version-only");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const doc = {
    id: "a",
    uri: "doc:a",
    content: {
      sha256: "same",
      views: [{ kind: "text" as const, view: "main", text: "unchanged", sha256: "same" }],
    },
  };
  assert.equal((await index.sync({ documents: [{ ...doc, version: "1" }] })).written, 1);
  assert.equal((await index.sync({ documents: [{ ...doc, version: "2" }] })).written, 0);
  assert.equal((await store.sourcesByPaths("default", ["a"]))[0]?.version, "2");
});
