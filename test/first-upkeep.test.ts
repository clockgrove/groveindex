import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LanceStore } from "../src/lance-store.ts";
import { tryLock } from "../src/ledger-lock.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

async function program(t: TestContext, dir: string) {
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, {
    embedders: [embedder],
    fields: {},
    lockTimeoutMs: 5_000,
  });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  return { index, store };
}

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

test("a save that comes while a program's first upkeep writes the indexes does not wait for it", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("first-upkeep");
  cleanupLast(t, dir);
  const before = await program(t, dir);
  await before.index.put(Array.from({ length: 40 }, (_, i) => note(`n${i}`)));
  await before.store.optimize();
  // Too few for an upkeep to be due, so the program ends with these outside the indexes.
  await before.index.put(Array.from({ length: 40 }, (_, i) => note(`more${i}`)));
  await before.index.close();

  const { index, store } = await program(t, dir);
  const { rowsName } = store["layout"];
  const stray = join(dir, `${rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  await writeFile(stray, "cut off");
  const table = (await store["table"](rowsName, "read"))!;
  const outside = async () => {
    const text = (await table.listIndices()).find(({ columns }) => columns[0] === "_searchText")!;
    return (await table.indexStats(text.name))!.numUnindexedRows;
  };
  const waiting = await outside();
  assert.ok(waiting >= 80, "each document's own row and its passage's");

  const optimize = table.optimize.bind(table);
  /** The rows each call found outside the text index, and whether the saves waited for it. */
  const calls: { rows: number; locked: boolean; stray: boolean }[] = [];
  let saved: string[] | undefined;
  t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
    const free = tryLock(dir, "step");
    free?.release();
    calls.push({ rows: await outside(), locked: !free, stray: existsSync(stray) });
    const work = optimize(o);
    // A save that waited for this call would fail with `store_locked`, as the call ends after it.
    saved ??= (await index.put(note("beside"))).writtenIds;
    const done = await work;
    return done;
  });
  await store.optimize();

  assert.deepEqual(saved, ["beside"]);
  assert.deepEqual(calls[0], { rows: waiting, locked: false, stray: true });
  // Under the lock it takes in the save that came between, and deletes what no version names.
  const { rows, ...second } = calls[1]!;
  assert.deepEqual(second, { locked: true, stray: true });
  assert.ok(rows < 10, `${rows} rows, and one save's are few`);
  assert.ok(!existsSync(stray));
  assert.equal(await outside(), 0);
  assert.equal((await index.list({ limit: 1000 })).documents.length, 81);
});
