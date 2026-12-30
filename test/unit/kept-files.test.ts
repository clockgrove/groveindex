import assert from "node:assert/strict";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { Ledger } from "../../src/ledger.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { Leftovers } from "../../src/take-over.ts";
import { Tenant } from "../../src/tenant.ts";
import { readApart } from "../helpers/erased.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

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

test("a file that cannot be deleted is told once, is not tried again by the upkeep, and stops no erasure", {
  skip:
    (process.platform === "win32" || process.getuid?.() === 0) &&
    "needs a folder whose files this process may not delete",
}, async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  await store.cacheVectors("/c/e", [{ sha256: "h", view: "", vec: new Float32Array([1, 0]) }]);
  // A version that stays keeps the files it names, and those of no other table.
  const stuck = "gone.lance/_versions/1.manifest";
  const [named, free] = ["gone.lance/data/1.lance", "other.lance/data/2.lance"];
  for (const file of [stuck, named, free]) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "rows");
  }
  list(dir, [stuck, named, free]);
  const told: unknown[] = [];
  store.onUndeleted = (error) => told.push(error);
  await chmod(join(dir, stuck, ".."), 0o500);
  assert.equal(await store.eraseDue(), true);
  const { complete, error } = await store.erase();
  assert.equal(complete, false);
  assert.match(error!.message, /could not be deleted \(EACCES\)/);
  assert.doesNotMatch(error!.message, /lance/);
  assert.equal(existsSync(join(dir, free)), false);
  assert.ok(existsSync(join(dir, named)));
  assert.equal(await store.eraseDue(), false);
  await store.erase();
  assert.equal(told.length, 1);
  assert.deepEqual((await store.removal()).error, error);
  // `gidx erase` tries it again, and so does a new start.
  await chmod(join(dir, stuck, ".."), 0o700);
  assert.deepEqual(await store.erase({ now: true }), { complete: true });
  for (const file of [stuck, named]) assert.equal(existsSync(join(dir, file)), false);
});

test("a change of embedders forgets no file that could not be deleted", {
  skip:
    (process.platform === "win32" || process.getuid?.() === 0) &&
    "needs a folder whose files this process may not delete",
}, async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  const embedder = (id: string) => Object.assign(new ScriptedEmbedder(8), { id }) as never;
  const told: unknown[] = [];
  const tenant = await Tenant.open({
    store: { dir },
    models: join(dir, "models"),
    embedder: embedder("old"),
    nextEmbedder: embedder("next"),
    onUndeleted: (error) => told.push(error),
  });
  t.after(() => tenant.close());
  const index = () => tenant.indexes.get("default") as LocalIndex;
  await tenant.served(index()).put({ id: "a", markdown: "a note" });
  const stuck = "gone.lance/data/1.lance";
  await mkdir(join(dir, stuck, ".."), { recursive: true });
  await writeFile(join(dir, stuck), "rows");
  list(dir, [stuck]);
  await chmod(join(dir, stuck, ".."), 0o500);
  t.after(() => chmod(join(dir, stuck, ".."), 0o700).catch(() => {}));
  const before = index();
  const { error } = await before.lanceStore!.erase();
  assert.ok(error);
  tenant.begin();
  await tenant.controlReindex("start");
  await until(async () => (await tenant.reindex()).state === "switched");
  assert.notEqual(index(), before);
  assert.deepEqual((await index().status()).removal, { complete: false, error });
  assert.equal(await index().lanceStore!.eraseDue(), false);
  assert.equal(told.length, 1);
  await chmod(join(dir, stuck, ".."), 0o700);
  assert.equal((await index().lanceStore!.erase({ now: true })).error, undefined);
  assert.equal(existsSync(join(dir, stuck)), false);
});

test("a follower deletes what its copy names no more after its time, and tries a failure once", {
  skip:
    (process.platform === "win32" || process.getuid?.() === 0) &&
    "needs a folder whose files this process may not delete",
}, async (t) => {
  const dir = await tempDir("kept-files");
  cleanupLast(t, dir);
  for (const name of ["a", "b"]) {
    await mkdir(join(dir, name));
    await writeFile(join(dir, name, "1.lance"), "rows");
  }
  const leftovers = new Leftovers();
  leftovers.seen(["a/1.lance", "b"], 0);
  assert.equal(await leftovers.drop(dir, 9, 10), undefined);
  assert.ok(existsSync(join(dir, "b")), "searches may still read it");
  await chmod(join(dir, "a"), 0o500);
  assert.equal(((await leftovers.drop(dir, 10, 10)) as { code: string }).code, "EACCES");
  assert.equal(existsSync(join(dir, "b")), false);
  leftovers.seen(["a/1.lance"], 20);
  assert.equal(await leftovers.drop(dir, 1_000, 10), undefined);
  assert.equal((leftovers.undeleted as { code: string }).code, "EACCES");
  await chmod(join(dir, "a"), 0o700);
  leftovers.seen([], 1_001);
  assert.equal(leftovers.undeleted, undefined);
});

test("a file that cannot be read for a check of its bytes fails the check", () => {
  assert.throws(() => readApart(join("no", "such", "ledger.db")), /could not be read/);
});
