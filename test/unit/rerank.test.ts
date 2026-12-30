import assert from "node:assert/strict";
import { it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { rerankerOf } from "../../src/rerank.ts";

it("reranks before limiting, keeping tied hits in fusion order and preserving signals", async (t) => {
  const dir = await tempDir("rerank");
  const calls: string[][] = [];
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    reranker: rerankerOf(async (query, texts) => {
      assert.equal(query, "garden");
      calls.push(texts);
      return texts.map((_, i) => Number(i === 9));
    }),
  });
  t.after(async () => {
    await index.close();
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
    reranker: rerankerOf(async () => assert.fail("unexpected rerank")),
  });
  t.after(async () => {
    await index.close();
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

it("reads passages only, and leaves a picture at the place the search gave it", async (t) => {
  const dir = await tempDir("rerank-places");
  const read: string[] = [];
  let reranking = false;
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    // It turns the order it is given around.
    reranker: rerankerOf(async (_, texts) => {
      if (reranking) read.push(...texts);
      return texts.map((_, i) => (reranking ? i : -i));
    }),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  await index.put([
    { id: "photo", bytes: Buffer.from("flower").toString("base64"), mediaType: "image/png" },
    { id: "a", markdown: "flower" },
    { id: "b", markdown: "flower garden plant" },
    { id: "c", markdown: "flower garden plant tree" },
  ]);
  const ids = async () => (await index.find({ words: "flower" })).hits.map((h) => h.id);
  const before = await ids();
  reranking = true;
  const after = await ids();
  assert.equal(after.indexOf("photo"), before.indexOf("photo"));
  const passages = (list: string[]) => list.filter((id) => id !== "photo");
  assert.deepEqual(passages(after), passages(before).reverse());
  assert.equal(read.length, 3);
  assert.ok(read.every((text) => text.startsWith("flower")));
});
