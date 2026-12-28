import assert from "node:assert/strict";
import { test } from "node:test";
import type { StoredText } from "../src/contract/documents.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("get returns whole characters and reaches the end at limit one", async (t) => {
  const dir = await tempDir("text-paging");
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const markdown = "😀abc";
  await index.put([{ id: "one", markdown }]);

  let offset: number | undefined = 0;
  let joined = "";
  for (const character of markdown) {
    assert.equal(offset, joined.length);
    const page: StoredText | undefined = (
      await index.get({ id: "one", text: { offset, limit: 1 } })
    )?.text;
    assert.ok(page);
    assert.equal(page.offset, offset);
    assert.equal(page.content, character);
    joined += page.content;
    offset = page.nextOffset;
  }
  assert.equal(offset, undefined);
  assert.equal(joined, markdown);
});
