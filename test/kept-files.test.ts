import assert from "node:assert/strict";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LanceStore } from "../src/lance-store.ts";
import { Ledger } from "../src/ledger.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { readApart } from "./helpers/erased.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

/** Lists files in the ledger of a folder, as a takeover does. */
function list(dir: string, paths: string[], since = 1) {
  const db = new DatabaseSync(join(dir, "ledger.db"));
  for (const path of paths) db.prepare("INSERT INTO kept VALUES (?, ?)").run(path, since);
  db.close();
}

test("the files of a table that is dropped leave the list of those to delete later", async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  const ledger = new Ledger(dir);
  t.after(() => ledger.close());
  // A new table of the name `a` can have a version of this name, which must stay.
  list(dir, ["a.lance/_versions/1.manifest", "a_b.lance/data/1.lance"]);
  ledger.dropped(["a"]);
  assert.deepEqual(ledger.kept(), ["a_b.lance/data/1.lance"]);
  assert.equal(ledger.keeps(1), false);
  ledger.unkept(ledger.kept());
  assert.equal(ledger.keeps(), false);
});

test("a table that is made again keeps its old files on the list until they are deleted", {
  skip:
    (process.platform === "win32" || process.getuid?.() === 0) &&
    "needs a folder whose files this process may not delete",
}, async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  const save = () =>
    store.cacheVectors("/c/e", [{ sha256: "h", view: "", vec: new Float32Array([1, 0]) }]);
  await save();
  // What a takeover leaves of a table that the writer before had dropped.
  const old = "vectors.lance/data/old.lance";
  await rm(join(dir, "vectors.lance"), { recursive: true });
  await mkdir(join(dir, old, ".."), { recursive: true });
  await writeFile(join(dir, old), "rows");
  list(dir, [old], Date.now());
  const ledger = await store.ledger(true);
  await chmod(join(dir, old, ".."), 0o500);
  await assert.rejects(save(), { code: "EACCES" });
  assert.deepEqual(ledger.kept(), [old]);
  assert.equal((await store.removal()).complete, false);
  await chmod(join(dir, old, ".."), 0o700);
  await save();
  assert.equal(existsSync(join(dir, old)), false);
  assert.deepEqual(ledger.kept(), []);
  assert.equal((await store.removal()).complete, true);
});

test("a removal names no time while files from before a takeover or files of the copy may hold what was removed before it", async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder() });
  t.after(() => index.close());
  await index.put({ id: "a", markdown: "a note" });
  const { at } = await index.remove("a");
  const ledger = new Ledger(dir);
  t.after(() => ledger.close());
  const old = "vectors.lance/data/old.lance";
  list(dir, [old], Date.now());
  ledger.mark("taken", "m1");
  const removal = async () => (await index.status()).removal;
  assert.deepEqual(await removal(), { complete: false });
  // Either one alone is enough.
  ledger.mark("taken", undefined);
  assert.deepEqual(await removal(), { complete: false });
  ledger.mark("taken", "m1");
  ledger.unkept([old]);
  assert.deepEqual(await removal(), { complete: false });
  ledger.mark("taken", undefined);
  const left = await removal();
  assert.equal(left?.complete, false);
  assert.ok(left.since! <= at);
});

test("a file that cannot be read for a check of its bytes fails the check", () => {
  assert.throws(() => readApart(join("no", "such", "ledger.db")), /could not be read/);
});
