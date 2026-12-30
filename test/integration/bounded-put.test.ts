import assert from "node:assert/strict";
import { it } from "node:test";
import { sourceDocument } from "../../src/portable.ts";
import { documentMeta, sha256Hex } from "../../src/source.ts";
import { LanceStore } from "../../src/lance-store.ts";
import type { Row } from "../../src/store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("one put reads just its own source row in a large LanceDB collection", async (t) => {
  const dir = await tempDir("bounded-put");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });

  await index.put({ id: "first", markdown: "original" });
  const [source] = await store.sources("default");
  const [hit] = await store.query({ vectors: true, limit: 1 });
  assert.ok(source && hit);
  const paths = Array.from({ length: 4096 }, (_, i) => `doc-${i}`);
  await store.upsert(
    paths.map((path) => ({
      ...(hit.row as Row),
      key: hit.row.key.replace("first", path),
      path,
      id: path,
    })),
  );
  await store.putSources(paths.map((path) => ({ ...source, path })));
  await store.optimize();

  const reads: string[][] = [];
  const lookup = store.sourcesByPaths.bind(store);
  store.sourcesByPaths = async (tree, paths) => {
    const rows = await lookup(tree, paths);
    reads.push(rows.map((row) => row.path));
    return rows;
  };
  const sources = store.sources.bind(store);
  store.sources = () => assert.fail("put read the full sources ledger");
  store.sourcePaths = () => assert.fail("put enumerated paths");

  const result = await index.put({ id: "first", markdown: "updated" });
  assert.deepEqual(result.writtenIds, ["first"]);
  // Once to answer, and again in the step that saves it.
  assert.ok(reads.length > 0);
  for (const read of reads) assert.deepEqual(read, ["first"]);
  assert.equal((await sources("default")).length, paths.length + 1);
});

it("sync checks freshness and ownership before reading the next source batch", async (t) => {
  const dir = await tempDir("bounded-sync");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const documents = Array.from({ length: 513 }, (_, i) => ({
    id: String(i),
    uri: `doc:${i}`,
    version: "1",
  }));
  await index.sync({
    documents: [
      {
        id: "0",
        uri: "doc:0",
        version: "1",
        content: {
          sha256: "a",
          views: [{ kind: "text", view: "main", sha256: sha256Hex("word"), text: "word" }],
        },
      },
    ],
  });
  const [source] = await store.sourcesByPaths("default", ["0"]);
  assert.ok(source);
  await store.putSources(
    documents
      .slice(1)
      .map((d) => ({ ...source, path: d.id, meta: documentMeta(sourceDocument(d), {}) })),
  );
  await store.optimize();
  const lookup = store.sourcesByPaths.bind(store);
  let batch = 0;
  let count = 0;
  store.sourcesByPaths = async (tree, paths) => {
    assert.ok(paths.length <= 256);
    const current = ++batch;
    const rows = await lookup(tree, paths);
    count += rows.length;
    return rows.map(
      (row) =>
        new Proxy(row, {
          get(target, key) {
            assert.equal(current, batch, "read from an earlier source batch");
            return Reflect.get(target, key);
          },
        }),
    );
  };
  const result = await index.sync({
    documents: documents.map((d) => (d.id === "0" ? { ...d, version: "2" } : d)),
  });
  assert.deepEqual(result.needed, ["0"]);
  // A sync that finds something to write takes its number and reads from the start again.
  assert.equal(count, 2 * 513);
});
