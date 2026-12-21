import assert from "node:assert/strict";
import { it } from "node:test";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("one put reads just its own source row in a large LanceDB collection", async (t) => {
  const dir = await tempDir("bounded-put");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });

  await index.put({ id: "first", markdown: "original" });
  const [source] = await store.sources("default");
  const [hit] = await store.query({ limit: 1 });
  assert.ok(source && hit);
  const paths = Array.from({ length: 4096 }, (_, i) => `doc-${i}`);
  await store.upsert(
    paths.map((path) => ({ ...hit.row, key: hit.row.key.replace("first", path), path, id: path })),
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
  assert.deepEqual(result.written, ["first"]);
  assert.deepEqual(reads, [["first"]]);
  assert.equal((await sources("default")).length, paths.length + 1);
});
