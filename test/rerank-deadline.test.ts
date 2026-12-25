import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { rerankerOf } from "../src/rerank.ts";

it("does not start reranking after cancellation during candidate lookup", async (t) => {
  const dir = await tempDir("rerank-deadline");
  const store = new MemoryStore();
  let calls = 0;
  const index = await LocalIndex.open({
    dir,
    store,
    fields: {},
    embedder: new ScriptedEmbedder(),
    source: {
      list: async () => [
        { id: "a", path: "a", uri: "doc://a", version: "1", text: "garden", fields: {} },
      ],
      load: async () => ({
        bytes: Buffer.from("plant"),
        views: [{ view: "main", kind: "text", text: "plant" }],
      }),
    },
    reranker: rerankerOf(async (_, texts) => {
      calls++;
      return texts.map(() => 1);
    }),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const controller = new AbortController();
  const query = store.query.bind(store);
  store.query = async (request) => {
    const hits = await query(request);
    if (request.filter?.some((term) => term.field === "view")) controller.abort();
    return hits;
  };
  await assert.rejects(
    index.find({ words: "garden", mode: "keyword", signal: controller.signal }),
    { code: "deadline_exceeded" },
  );
  await setImmediate();
  assert.equal(calls, 0);
  await index.find({ words: "garden", mode: "keyword" });
  assert.equal(calls, 1);
});
