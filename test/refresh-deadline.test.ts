import assert from "node:assert/strict";
import { it } from "node:test";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { acquireWriteLock } from "../src/lock.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("finishes replacing rows and sources when find is aborted during publication", async (t) => {
  const dir = await tempDir("refresh-deadline");
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { fields: {}, embedders: [embedder] });
  let version = "first";
  const index = await LocalIndex.open({
    dir,
    embedder,
    fields: {},
    store,
    source: {
      list: async () => [
        { id: "a", path: "a", uri: "doc://a", version, text: version, fields: {} },
      ],
      load: async () => ({ bytes: Buffer.from(version), views: [] }),
    },
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  await index.find({ words: version });
  version = "second";
  const controller = new AbortController();
  const remove = store.removePaths.bind(store);
  store.removePaths = async (tree, paths) => {
    await remove(tree, paths);
    controller.abort();
  };
  await assert.rejects(index.find({ words: version, signal: controller.signal }), {
    code: "deadline_exceeded",
  });
  // The caller stops waiting immediately. Inspect the committed batch after the writer exits.
  const lock = await acquireWriteLock(dir);
  try {
    assert.deepEqual(
      (await store.sources(index.collection)).map((s) => s.version),
      [version],
    );
    assert.deepEqual(
      (await index.list()).documents.map((d) => d.id),
      ["a"],
    );
  } finally {
    await lock.release();
  }
});
