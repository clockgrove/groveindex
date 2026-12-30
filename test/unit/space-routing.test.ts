import assert from "node:assert/strict";
import { it } from "node:test";
import { CANARY_TEXT } from "../../src/canary.ts";
import { wrapMarkdown } from "../../src/canonical.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { indexedInputs, type Embedder } from "../../src/embedder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MODEL_MANIFEST } from "../../src/model-manifest.ts";
import { CHARACTERS } from "../../src/passages.ts";
import type { Source } from "../../src/source.ts";
import { openSurfaceIndex } from "../../src/surface.ts";
import { viewsOf } from "../../src/views.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const media: Embedder = {
  id: MODEL_MANIFEST.id,
  revision: "1",
  dimension: 2,
  embedTexts: async (texts) => texts.map(() => new Float32Array([1, 0])),
};

it("hosted text keeps one character-sized passage in pending and sync with default SigLIP", async (t) => {
  const dir = await tempDir("hosted-routing");
  const sent: string[] = [];
  const hosted = {
    ...media,
    id: "hosted",
    hosted: { route: "direct", vendor: "test", model: "test", retention: "zero", inputs: ["text"] },
    async embedTexts(texts: string[]) {
      sent.push(...texts);
      return media.embedTexts(texts);
    },
  };
  const index = await openSurfaceIndex(
    { folder: dir, models: dir, spaces: [hosted] },
    { load: async () => media },
  );
  assert.ok(index instanceof LocalIndex);
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const text = "cat ".repeat(300).trim();
  const bytes = Buffer.from(text);
  const source: Source = {
    list: async () => [{ id: "book", uri: "file:book", path: "book", version: "1" }],
    load: async (_, model) => ({
      bytes,
      views: viewsOf(wrapMarkdown(text), {}, "book", model),
    }),
  };
  const pending = await pendingSource(index, source);
  assert.equal(pending.spaces.find((s) => s.space === hosted.id)?.texts, 3);
  await syncSource(index, source);
  assert.deepEqual(sent.sort(), ["", CANARY_TEXT, text].sort());
  assert.equal((await pendingSource(index, source)).texts, 0);
});

it("rejects multiple passage models when opening in either order", async () => {
  const e5 = {
    ...media,
    id: "e5",
    passageModel: { window: 512, prefix: "passage: ", count: (s: string) => s.length },
  };
  const mini = { ...e5, id: "mini", passageModel: { ...e5.passageModel, window: 256, prefix: "" } };
  for (const spaces of [
    [e5, mini],
    [mini, e5],
  ]) {
    await assert.rejects(
      LocalIndex.open({ dir: ".", store: { memory: true }, fields: {}, embedder: media, spaces }),
      /only one passage model/,
    );
  }
});

it("hosted spaces share an index, and the image model embeds text beside them", async (t) => {
  const hosted = (id: string): Embedder => ({
    ...media,
    id,
    paid: true,
    passageModel: CHARACTERS,
  });
  const index = await LocalIndex.open({
    dir: ".",
    store: { memory: true },
    fields: {},
    embedder: media,
    spaces: [hosted("one"), hosted("two")],
  });
  t.after(() => index.close());
  const local: Embedder = { ...hosted("mini"), paid: false };
  assert.ok(indexedInputs(media, [media, hosted("one")]).includes("text"));
  assert.ok(!indexedInputs(media, [media, local]).includes("text"));
});
