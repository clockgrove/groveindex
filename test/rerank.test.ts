import assert from "node:assert/strict";
import { it } from "node:test";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("reranks before limiting, keeping tied hits in fusion order and preserving signals", async (t) => {
  const dir = await tempDir("rerank");
  const calls: string[][] = [];
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    reranker: async (query, texts) => {
      assert.equal(query, "garden");
      calls.push(texts);
      return texts.map((_, i) => Number(i === 9));
    },
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  await index.put(
    Array.from({ length: 12 }, (_, i) => ({ id: String(i), markdown: "garden plant " + i })),
  );
  const { hits: fused } = await index.find({
    words: "garden",
    limit: 12,
    merge: { limit: 12, examples: [] },
  });
  const { hits } = await index.find({ words: "garden", limit: 3 });
  assert.deepEqual(calls, [fused.slice(0, 10).map((h) => h.text)]);
  assert.deepEqual(hits, [
    { ...fused[9], rank: 1 },
    { ...fused[0], rank: 2 },
    { ...fused[1], rank: 3 },
  ]);
});

it("keeps media-only and example searches out of the cross-encoder", async (t) => {
  const dir = await tempDir("rerank-media");
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    reranker: async () => assert.fail("unexpected rerank"),
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  await index.put({
    id: "photo",
    bytes: Buffer.from("flower").toString("base64"),
    mediaType: "image/png",
  });
  assert.equal((await index.find({ words: "flower" })).hits[0]?.media, "image");
  await index.put({ id: "doc", markdown: "flower garden" });
  const { hits } = await index.find({ words: "flower", like: { id: "photo" } });
  assert.ok(hits.some((h) => h.id === "doc"));
});
