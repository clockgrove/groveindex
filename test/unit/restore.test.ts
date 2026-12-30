import assert from "node:assert/strict";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { LocalIndex } from "../../src/local.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a restored copy of a folder has the documents as they were copied", {
  timeout: 180_000,
}, async (t) => {
  const dir = await tempDir("restore");
  cleanupLast(t, dir);
  const at = (name: string) => join(dir, name);
  const store = { dir: at("live") };
  /** The steps of docs/operations.md: copy the folder to a new place, or put a copy back. */
  const copy = async (from: string, to: string) => {
    await rm(at(to), { recursive: true, force: true });
    await cp(at(from), at(to), { recursive: true });
  };
  const open = async () =>
    (await openIndex({
      backend: "local",
      dir,
      store,
      fields: { title: "string" },
      embedder: new ScriptedEmbedder(),
    })) as LocalIndex;
  const stop = (index: LocalIndex) => index.close();
  const documents = async (index: LocalIndex) =>
    (await index.list()).documents.map((d) => [d.id, d.fields.title]).sort();

  const first = await open();
  await first.put([
    { id: "kept", markdown: "The kiln was relit.", fields: { title: "Before" } },
    { id: "gone", markdown: "A lantern by the gate." },
  ]);
  const { job } = await first.submit({ documents: { id: "sent", markdown: "A deep well." } });
  await (await first.jobs()).wait(job);
  const copied = await documents(first);
  await stop(first);
  await copy("live", "copy");

  const second = await open();
  await second.put({ id: "kept", markdown: "The kiln is cold.", fields: { title: "After" } });
  await second.put({ id: "later", markdown: "A new roof." });
  await second.remove("gone");
  await second.finishRemoval({ now: true });
  await stop(second);
  await copy("copy", "live");

  const restored = await open();
  t.after(() => restored.close());
  assert.deepEqual(await documents(restored), copied);
  assert.equal((await restored.find({ words: "relit", mode: "keyword" })).hits[0]?.id, "kept");
  assert.equal((await restored.find({ words: "deep well" })).hits[0]?.id, "sent");
  assert.deepEqual((await restored.find({ words: "roof", mode: "keyword" })).hits, []);
  // It takes writes, and what was removed after the copy can be removed again.
  await restored.put({ id: "later", markdown: "A new roof." });
  assert.equal((await restored.remove("gone")).removed, 1);
  assert.deepEqual(await restored.finishRemoval({ now: true }), { complete: true });
  assert.equal((await restored.status()).documents, 3);
});
