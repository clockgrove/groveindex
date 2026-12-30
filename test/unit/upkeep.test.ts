import assert from "node:assert/strict";
import { it } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("a merge between the two reads of a cached vector's lookup leaves out nothing", async (t) => {
  const dir = await tempDir("upkeep");
  const embedder = new ScriptedEmbedder(8);
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  t.after(async () => {
    store.close();
    await cleanup(dir);
  });
  const texts = Array.from({ length: 300 }, (_, i) => `note ${i}`);
  const vectors = await embedder.embedTexts(texts);
  await store.cacheVectors(
    "e",
    texts.map((sha256, i) => ({ sha256, view: "", vec: vectors[i]! })),
  );
  const asked = [{ sha256: "note 7", view: "" }];
  const [cached] = await store.cachedVectors("e", [...asked, { sha256: "none", view: "" }]);
  assert.deepEqual(cached!.vec, vectors[7]);
  const table = (await store["table"]("vectors", "read"))!;
  const take = table.takeRowIds.bind(table);
  const moved = t.mock.method(table, "takeRowIds", () => {
    moved.mock.restore();
    return take([2n ** 40n]);
  });
  assert.equal((await store.cachedVectors("e", asked)).length, 1);
  assert.equal(moved.mock.callCount(), 1);
});
