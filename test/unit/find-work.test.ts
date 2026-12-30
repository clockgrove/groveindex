import assert from "node:assert/strict";
import { test } from "node:test";
import { Query } from "@lancedb/lancedb";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a search asks the folder no more often than it must", async (t) => {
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

  // The embedders, the words together and one by one, the rows, and what a source wrote.
  const select = t.mock.method(Query.prototype, "select");
  assert.deepEqual(await index.find(query), first);
  const asked = select.mock.callCount();
  assert.ok(asked > 0 && asked <= 6, `${asked} queries, and at most 6 are allowed`);
});
