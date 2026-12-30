import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

function endpointIndex(dir: string) {
  return (model: string) =>
    LocalIndex.open({
      dir,
      collection: "notes",
      fields: {},
      embedder: new ScriptedEmbedder(),
      spaces: [
        {
          id: "local-endpoint",
          revision: model,
          dimension: 2,
          localEndpoint: { host: "127.0.0.1:11434", model, local: true },
          embedTexts: async (texts) => texts.map(() => Float32Array.of(1, 0)),
        },
      ],
    });
}

test("Lance records the text endpoint that built the index and refuses a changed model", async (t) => {
  const dir = await tempDir("endpoint-record");
  t.after(() => cleanup(dir));
  const open = endpointIndex(dir);
  const localEndpoint = { host: "127.0.0.1:11434", model: "first", local: true };
  const index = await open("first");
  const doc = { id: "one", markdown: "water lilies" };
  try {
    await index.put(doc);
    assert.deepEqual((await index.collections())[0]?.spaces[1], {
      id: "local-endpoint",
      revision: "first",
      dimension: 2,
      localEndpoint,
    });
  } finally {
    await index.close();
  }
  const reopened = await open("second");
  try {
    const status = await reopened.status();
    assert.deepEqual(status.localEndpoint, { ...localEndpoint, dimension: 2 });
    assert.equal(status.retention, undefined);
    await assert.rejects(reopened.put(doc), {
      code: "embedder_changed",
      hint: /Rebuild the index/,
    });
  } finally {
    await reopened.close();
  }
});

test("a stale endpoint's status names the model of the rebuild, and its search is refused", async (t) => {
  const dir = await tempDir("endpoint-rebuild");
  t.after(() => cleanup(dir));
  const open = endpointIndex(dir);
  const documents = (...ids: string[]) =>
    ids.map((id) => ({
      id,
      uri: `doc://${id}`,
      version: "1",
      text: id,
      content: { sha256: id, views: [] },
    }));
  const first = await open("first");
  try {
    await first.sync({ documents: documents("deleted") });
    assert.equal((await first.status()).documents, 1);
  } finally {
    await first.close();
  }
  const second = await open("second");
  try {
    await second.sync({ documents: documents("two", "three"), rebuild: true });
    const status = await second.status();
    assert.equal(status.documents, 2);
    assert.equal(status.localEndpoint?.model, "second");
  } finally {
    await second.close();
  }
  const stale = await open("first");
  try {
    // The rebuild took the documents out of the first model's table.
    const status = await stale.status();
    assert.equal(status.documents, 0);
    assert.equal(status.localEndpoint?.model, "second");
    await assert.rejects(stale.find({ words: "deleted" }), { code: "embedder_changed" });
  } finally {
    await stale.close();
  }
});
