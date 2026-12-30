/** In a folder, a filter never returns a document whose change was answered before the search began. */
import { test } from "node:test";
import { filtered } from "../../bench/container/proof.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a filter is right while documents move in and out of it and the upkeep runs", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("filter-after-change");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    fields: { group: "string" },
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => index.close());
  let moving = true;
  // Files are written again and old versions deleted, under the searches.
  const upkeep = (async () => {
    let rounds = 0;
    for (; moving; rounds++) await index.finishRemoval({ now: true });
    return rounds;
  })();
  try {
    t.diagnostic(await filtered({ client: index }, 0.1, 12));
  } finally {
    moving = false;
    t.diagnostic(`${await upkeep} rounds of upkeep`);
  }
});
