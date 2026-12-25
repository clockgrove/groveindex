import assert from "node:assert/strict";
import { test } from "node:test";
import { Query } from "@lancedb/lancedb";
import type { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

test("a search asks the folder few things, and for its build only after a write", async (t) => {
  const dir = await tempDir("find-work");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(64), fields: {} });
  t.after(() => index.close());
  await index.put([
    { id: "ferry", markdown: "The harbour ferry leaves at dusk." },
    { id: "mill", markdown: "A windmill beside the harbour." },
    {
      id: "photo",
      bytes: Buffer.from("harbour lantern").toString("base64"),
      mediaType: "image/png",
    },
  ]);
  const query = { words: "harbour lantern dusk" };
  const first = await index.find(query);
  assert.equal(first.indexes[0]?.builtFrom, null);

  // The embedders, the words together and one by one, the rows, and whether a source wrote any.
  const select = t.mock.method(Query.prototype, "select");
  assert.deepEqual(await index.find(query), first);
  assert.equal(select.mock.callCount(), 7);
  select.mock.restore();

  const store = index.lanceStore as LanceStore;
  const built = { head: "a", at: "2026-01-01T00:00:00.000Z" };
  await store.recordBuiltFrom("default", built);
  assert.deepEqual((await index.find(query)).indexes[0]?.builtFrom, built);
});
