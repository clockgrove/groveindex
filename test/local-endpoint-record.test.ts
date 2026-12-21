import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("Lance records the text endpoint that built the index and refuses a changed model", async (t) => {
  const dir = await tempDir("endpoint-record");
  t.after(() => cleanup(dir));
  const localEndpoint = { host: "127.0.0.1:11434", model: "first", local: true };
  const open = (model: string) =>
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
          localEndpoint: { ...localEndpoint, model },
          embedTexts: async (texts) => texts.map(() => Float32Array.of(1, 0)),
        },
      ],
    });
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
