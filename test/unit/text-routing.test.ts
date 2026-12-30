import assert from "node:assert/strict";
import { it } from "node:test";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import type { Embedder } from "../../src/embedder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MODEL_MANIFEST } from "../../src/model-manifest.ts";
import type { Source } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("sync budgets and caches contextual text and transcript vectors separately from image queries", async (t) => {
  const dir = await tempDir("routing");
  const documents: string[] = [];
  const queries: string[] = [];
  const images: string[] = [];
  const record = (calls: string[]) => async (texts: string[]) => {
    calls.push(...texts);
    return texts.map((text) => new Float32Array(text.includes("Compass") ? [1, 0] : [0, 1]));
  };
  const passageModel = { window: 40, count: (s: string) => s.length, prefix: "body: " };
  const text: Embedder = {
    id: "passages",
    revision: "1",
    dimension: 2,
    passageModel,
    embedTexts: record(documents),
    embedQueries: record(queries),
  };
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: {
      id: MODEL_MANIFEST.id,
      revision: "1",
      dimension: 2,
      inputs: ["image", "text"],
      embedTexts: record(images),
      embedImages: async (pictures) => pictures.map(() => new Float32Array([0, 1])),
    },
    spaces: [text],
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  let context = "Compass › North";
  const anchor = { startS: 3, endS: 8 };
  const source: Source = {
    list: async () => [
      { id: "book", uri: "file:book", path: "book", version: context, text: "Summary" },
    ],
    load: async (_, model) => {
      assert.equal(model, passageModel);
      return {
        bytes: new Uint8Array([1]),
        views: [
          { view: "spoken", kind: "transcript", text: "Navigate", context, anchor },
          {
            view: "written",
            kind: "text",
            text: "Navigate",
            context: "Chart",
            anchor: { page: 1 },
          },
          {
            view: "long",
            kind: "text",
            text: "look here ".repeat(10),
            context: "Chart",
            anchor: { page: 2 },
          },
        ],
      };
    },
  };
  const pending = await pendingSource(index, source);
  await syncSource(index, source);
  assert.equal(pending.texts, documents.length);
  assert.deepEqual(documents.slice(0, 2), [
    "body: Compass › North\nNavigate",
    "body: Chart\nNavigate",
  ]);
  assert.ok(documents.every((s) => s.length <= 40));
  assert.deepEqual(images, []);
  // The image space is asked once there is a picture.
  await index.put({ id: "photo", bytes: btoa("a red lantern"), mediaType: "image/png" });
  const { hits } = await index.find({ words: "Compass" });
  assert.deepEqual(queries, ["Compass"]);
  assert.deepEqual(images, ["Compass"]);
  assert.equal(hits[0]?.text, "Navigate");
  assert.deepEqual(hits[0]?.anchor, anchor);
  context = "Compass › West";
  documents.length = 0;
  assert.equal((await pendingSource(index, source)).texts, 1);
  await syncSource(index, source);
  assert.deepEqual(documents, ["body: Compass › West\nNavigate"]);
});
