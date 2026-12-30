import assert from "node:assert/strict";
import { test } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("a document replaced while it is read is not returned past the filter", async (t) => {
  const dir = await tempDir("replaced");
  const embedder = new ScriptedEmbedder(8);
  const fields = { group: "string", release: "version" } as const;
  const store = await LanceStore.open(dir, { embedders: [embedder], fields });
  const index = await LocalIndex.open({ dir, embedder, fields, store });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const put = (group: string, release: string) =>
    index.put([
      { id: "kept", markdown: "kept", fields: { group: "open", release: "1.0.0" } },
      { id: "moved", markdown: `for ${group}`, fields: { group, release } },
    ]);
  const names = store.names.bind(store);
  const open = [{ field: "group", op: "=" as const, value: "open" }];
  for (const read of [
    async () => (await index.find({ filter: open })).hits.map((h) => h.id),
    async () => (await index.list({ filter: open })).documents.map((d) => d.id),
  ]) {
    await put("open", "1.0.0");
    let replaced = false;
    store.names = async function* (filter) {
      yield* names(filter);
      await put("closed", "2.0.0");
      replaced = true;
    };
    assert.deepEqual(await read(), ["kept"]);
    assert.ok(replaced);
    store.names = names;
  }
});
