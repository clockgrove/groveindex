import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { mixed, note } from "../helpers/mixed-work.ts";

const timeout = 300_000;
const fields = { group: "string" } as const;

async function open(t: TestContext) {
  const dir = await tempDir("mixed-work");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields });
  const index = await LocalIndex.open({ store, embedder, fields, dir });
  t.after(() => index.close());
  return { dir, store, index };
}

test("the erasure of a removal deletes no file that a save has yet to commit", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t);
  await index.put([note("kept"), note("removed")]);
  await index.remove("removed");
  await store.idle();
  // A save that has written its rows' file, and whose version does not name it yet.
  const file = join(dir, `${store["layout"].rowsName}.lance`, "data", "uncommitted.lance");
  const [written, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const commit = store.stamped.bind(store);
  const held = t.mock.method(store, "stamped", async (...args: Parameters<typeof commit>) => {
    held.mock.restore();
    await writeFile(file, "rows");
    written.resolve();
    await go.promise;
    assert.ok(existsSync(file), "the save's file is there when it commits");
    return commit(...args);
  });
  const saving = index.put(note("saved"));
  await written.promise;
  // The erasure is over, or it waits for the save's lock.
  const waits = Promise.withResolvers<void>();
  const tryHold = store.tryHold.bind(store);
  t.mock.method(store, "tryHold", async () => {
    const free = await tryHold();
    if (!free) waits.resolve();
    return free;
  });
  const erasing = store.erase({ now: true });
  await Promise.race([erasing, waits.promise]);
  go.resolve();
  await saving;
  await erasing;
  assert.deepEqual((await index.list({})).documents.map(({ id }) => id).sort(), ["kept", "saved"]);
});

test("puts, replacements, patches, removals, searches and upkeep at once leave a whole index", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t);
  const holds = await mixed(index, store, 4);
  await holds(index, dir);
});
