import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import type { StoreSpec } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { noBucket, throughBucket } from "./helpers/bucket.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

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

const note = (id: string, word = id) => ({ id, markdown: `${word} is a note about a lantern` });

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

/** Runs every kind of work at once, and gives a check that an index holds what was answered. */
async function mixed(index: LocalIndex, store: LanceStore, rounds: number) {
  /** The word that finds each document, and its group. */
  const live = new Map<string, { word: string; group?: string }>();
  await index.put(
    Array.from({ length: 3 * rounds }, (_, i) => {
      live.set(`old${i}`, { word: `old${i}` });
      return note(`old${i}`);
    }),
  );
  let writing = true;
  const writer = async (own: number) => {
    for (let round = 0; round < rounds; round++) {
      const [id, old] = [`new${own}x${round}`, `old${own * rounds + round}`];
      await index.put(note(id));
      await index.put(note(id, `${id}again`));
      live.set(id, { word: `${id}again` });
      await index.patch(id, { group: `group${own}` });
      live.get(id)!.group = `group${own}`;
      await index.remove(old);
      live.delete(old);
    }
  };
  const beside = async (work: () => Promise<unknown>) => {
    while (writing) {
      await work();
      await sleep(10);
    }
  };
  await Promise.all([
    Promise.all([0, 1, 2].map(writer)).finally(() => {
      writing = false;
    }),
    beside(() => index.find({ words: "a note about a lantern" })),
    beside(() => store.erase({ now: true })),
    beside(async () => store.upkeepSoon()),
  ]);
  return async (index: LocalIndex, dir: string) => {
    // Another program reads every file that the newest versions name.
    const db = await (await import("@lancedb/lancedb")).connect(dir);
    for (const name of await db.tableNames()) await (await db.openTable(name)).query().toArray();
    const { documents } = await index.list({ limit: 1000 });
    assert.deepEqual(documents.map(({ id }) => id).sort(), [...live.keys()].sort());
    for (const [id, { word, group }] of live) {
      const { hits } = await index.find({ words: word, mode: "keyword", limit: 1 });
      assert.equal(hits[0]?.id, id);
      assert.equal((await index.get({ id }))?.fields.group, group);
    }
  };
}

test("puts, replacements, patches, removals, searches and upkeep at once leave a whole index", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t);
  const holds = await mixed(index, store, 4);
  await holds(index, dir);
});

test("the same work leaves a whole index in the folder and in its copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    savedInCopy: true,
  };
  const start = async () => {
    const dir = await tempDir("mixed-work");
    cleanupLast(t, dir);
    const store: StoreSpec = { dir, copy };
    const embedder = new ScriptedEmbedder();
    const index = (await openIndex({
      backend: "local",
      dir,
      store,
      embedder,
      fields,
    })) as LocalIndex;
    t.after(() => index.close());
    return { dir, index };
  };
  const first = await start();
  const holds = await mixed(first.index, first.index.lanceStore!, 2);
  await holds(first.index, first.dir);
  await first.index.close();
  // The disk is lost: a server on an empty one has all that was answered, from the copy.
  const next = await start();
  await holds(next.index, next.dir);
});
