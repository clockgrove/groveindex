import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connect, type Table } from "@lancedb/lancedb";
import { FRAGMENT_ROWS, isConflict, mergeFiles } from "../../src/lance-store/compact.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { until } from "../helpers/until.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("LanceDB's too many concurrent writers is a lost commit", () => {
  assert.equal(isConflict(new Error("LanceError: Too many concurrent writers")), true);
  assert.equal(isConflict(new Error("Too many open files")), false);
});

test("fragment erasure keeps patch-only files and yields to a first-try patch between steps", async (t) => {
  const dir = await tempDir("fragment-erasure");
  cleanupLast(t, dir);
  const options = { dir, embedder: new ScriptedEmbedder(), fields: { size: "number" as const } };
  const first = await LocalIndex.open(options);
  const word = "uniquelygonecobalt";
  for (const group of ["a", "b", "c"]) {
    await first.put(
      Array.from({ length: 8 }, (_, i) => ({
        id: group + i,
        markdown: group === "a" && i === 0 ? word : "ordinary text " + group + i,
        fields: { size: 0 },
      })),
    );
  }
  // More than a tenth of each original file is now dead. The removed document
  // has bytes both in its original file and in the first patch's file.
  for (const group of ["a", "b", "c"]) await first.patch([group + "0", group + "1"], { size: 1 });
  await first.remove("a0");
  await first.close();

  const index = await LocalIndex.open(options);
  const store = index.lanceStore!;
  await store.idle();
  const table = (await store["table"](store.layout.rowsName, "read"))!;
  const file = async (id: string) => {
    const [row] = await table
      .query()
      .where(`_row = 'part' AND id = '${id}'`)
      .select(["_rowid"])
      .toArray();
    return Number(BigInt(row._rowid) >> 32n);
  };
  const ids = ["a1", "a2", "b1", "b2", "c1", "c2"];
  const before = await Promise.all(ids.map(file));
  assert.equal(new Set(before).size, 6);
  const indexes = await table.listIndices();
  assert.ok(indexes.length > 0);
  let steps = 0,
    patches = 0,
    attempts = 0;
  const merge = table.mergeInsert.bind(table);
  t.mock.method(table, "mergeInsert", (...args: Parameters<typeof merge>) => {
    attempts++;
    return merge(...args);
  });
  const erasures: number[] = [];
  store.onUpkeep = (_, work) => {
    for (const w of work)
      if (w.table === store.documentsTable && w.kind === "erasure" && w.startedAt)
        erasures.push(w.ms);
  };
  let children = 0;
  const builds = channel("child_process");
  const started = (info: unknown) => {
    const { process } = info as { process: ChildProcess };
    process.once("spawn", () => {
      if (process.spawnargs.some((arg) => arg.includes("vector-worker"))) children++;
    });
  };
  builds.subscribe(started);
  t.after(() => {
    builds.unsubscribe(started);
  });
  const coverage = async (indexed: boolean) => {
    assert.equal((await table.listIndices()).length, indexes.length);
    for (const { name } of indexes) {
      const stats = await table.indexStats(name);
      assert.ok(
        stats && stats.numUnindexedRows <= (indexed ? 0 : FRAGMENT_ROWS) + 2 * patches,
        name,
      );
    }
  };
  const ledger = await store.ledger(true);
  let patch: Promise<unknown> | undefined;
  const inner = store as unknown as { rework(t: Table, step: object): Promise<void> };
  const rework = inner.rework.bind(store);
  t.mock.method(inner, "rework", async (t: Table, step: object) => {
    if (t === table && "index" in step) assert.equal(steps, 2);
    if (t === table && "files" in step) {
      assert.equal(tryLock(dir, "step"), undefined);
      if (++steps === 1) {
        patch = index.patch(["b3"], { size: 2 }).then((result) => assert.equal(result.patched, 1));
        await until(async () => ledger.waiting().some((row) => row.kind === "patch"));
        patches++;
      } else assert.equal(attempts, 1);
    }
    await rework(t, step);
    if (t === table) await coverage("index" in step);
  });
  // Ordinary removal leaves unrelated patches until their own deadline.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(121_000);
  assert.equal((await index.finishRemoval()).complete, false);
  t.mock.timers.tick(121_000);
  assert.deepEqual(await index.finishRemoval(), { complete: true });
  await patch;
  assert.deepEqual({ steps, patches, attempts }, { steps: 2, patches: 1, attempts: 1 });
  assert.ok(children >= 1);
  assert.ok(erasures.length >= steps && erasures.every((ms) => ms > 0));
  const after = await Promise.all(ids.map(file));
  assert.deepEqual(
    ids.filter((_, i) => after[i] !== before[i]),
    ["a1", "a2"],
  );
  assert.ok((await table.stats()).fragmentStats.lengths.max <= FRAGMENT_ROWS);
  assert.equal((await mergeFiles(table, 0, true)).merged, true);
  await index.close();
  await absent(dir, word);
});

async function absent(dir: string, word: string) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    assert.equal((await readFile(path)).includes(word), false, path);
  }
}

test("patch cleanup is scheduled even if the folder goes quiet", async (t) => {
  const dir = await tempDir("patch-deadline");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { size: "number" },
  });
  t.after(() => index.close());
  const store = index.lanceStore!;
  await index.put([
    { id: "one", markdown: "held", fields: { size: 1 } },
    { id: "two", markdown: "kept", fields: { size: 1 } },
  ]);
  await store.idle();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await index.patch(["one"], { size: 2 });
  await store.idle();
  const [patch] = await store.removals();
  assert.equal(patch?.rewrittenAt, 0);
  const day = 24 * 60 * 60_000;
  t.mock.timers.tick(day - 3 * 60_000);
  await store.idle();
  assert.ok((await store.removals()).some((r) => r.rewrittenAt > 0));
  t.mock.timers.tick(3 * 60_000);
  await store.idle();
  assert.deepEqual(await store.removals(), []);
});

test("an explicit merge queued during deletion cannot hide the removal behind a patch", async (t) => {
  const dir = await tempDir("merge-delete");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { size: "number" },
  });
  const word = "unmistakableamber";
  for (const group of ["a", "b", "c"])
    await index.put(
      Array.from({ length: 8 }, (_, i) => ({
        id: group + i,
        markdown: group + i === "a0" ? word : "ordinary",
        fields: { size: 0 },
      })),
    );
  const store = index.lanceStore!;
  await store.idle();
  const table = (await store["table"](store.layout.rowsName, "read"))!;
  const remove = table.delete.bind(table);
  let merging: Promise<void> | undefined;
  t.mock.method(table, "delete", async (where: string) => {
    assert.equal(tryLock(dir, "step"), undefined);
    merging ??= store.optimize();
    return remove(where);
  });
  await index.remove("a0");
  assert.ok(merging);
  await merging;
  await index.put([
    { id: "d1", markdown: "another" },
    { id: "d2", markdown: "untouched" },
  ]);
  await index.patch(["b1", "d1"], { size: 1 });
  await store.idle();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(121_000);
  assert.equal((await index.finishRemoval()).complete, false);
  t.mock.timers.tick(121_000);
  assert.deepEqual(await index.finishRemoval(), { complete: true });
  await index.close();
  await absent(dir, word);
});

test("a patch that was refused and sent again is recorded once", async (t) => {
  const dir = await tempDir("patch-refused");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const fields = { size: "number" } as const;
  let free = Number.MAX_SAFE_INTEGER;
  const freeBytes = async () => free;
  const store = await LanceStore.open(dir, { embedders: [embedder], fields, freeBytes });
  const index = await LocalIndex.open({ store, dir, embedder, fields });
  t.after(() => index.close());
  await index.put({ id: "a", markdown: "ordinary", fields: { size: 0 } });
  free = 1000;
  await assert.rejects(index.patch(["a"], { size: 1 }), { code: "disk_full" });
  assert.deepEqual(await store.removals(), []);
  free = Number.MAX_SAFE_INTEGER;
  await index.patch(["a"], { size: 1 });
  assert.equal((await store.removals()).length, 1);
});

test("native compaction can merge three neighbouring files that lost a tenth of their rows", async (t) => {
  const dir = await tempDir("merge-three");
  cleanupLast(t, dir);
  const db = await connect(dir);
  t.after(() => db.close());
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: from + i }));
  const table = await db.createTable("documents", rows(0, FRAGMENT_ROWS));
  for (let file = 1; file < 3; file++) await table.add(rows(file * FRAGMENT_ROWS, FRAGMENT_ROWS));
  for (let file = 0; file < 3; file++) {
    const from = file * FRAGMENT_ROWS;
    await table.delete(`id >= ${from} AND id < ${from + 910}`);
  }
  for (let i = 0; i < 3; i++) await table.add(rows(100_000 + i, 1));
  assert.equal((await mergeFiles(table, 0, true)).merged, true);
});

test("an origin reset erases source-only rows from a shared file", async (t) => {
  const dir = await tempDir("source-reset");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  const word = "vanishingmalachite";
  const sources = [word, "retained"].map((path) => ({
    tree: "t",
    path,
    origin: path,
    version: "1",
    sha256: path,
    meta: path,
  }));
  await store.putSources(sources);
  await store.resetOrigin("t", word, { keepVectors: false });
  assert.deepEqual(await store.erase({ now: true }), { complete: true });
  assert.deepEqual(await store.sourcesByPaths("t", [word, "retained"]), [sources[1]]);
  store.close();
  await absent(dir, word);
});

test("explicit erase clears an unrelated patch alongside a removal", async (t) => {
  const dir = await tempDir("explicit-erase");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { label: "string" },
  });
  const word = "formeramethyst";
  await index.put([
    { id: "one", markdown: "one", fields: { label: word } },
    { id: "two", markdown: "two" },
  ]);
  await index.put({ id: "three", markdown: "three" });
  await index.patch(["one"], { label: "new" });
  await index.remove("three");
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await index.lanceStore!.removals(), []);
  await index.close();
  await absent(dir, word);
});

for (const sources of ["without", "with stale"]) {
  test(`an older removal ${sources} fragment ids leaves no text in the store`, async (t) => {
    const dir = await tempDir("old-removal");
    cleanupLast(t, dir);
    const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
    const store = index.lanceStore!;
    const word = "lostchartreuse";
    await index.put([
      { id: "gone", markdown: word },
      { id: "kept", markdown: "ordinary" },
    ]);
    await store.idle();
    const name = store.documentsTable;
    const before = await store["fragments"](name);
    if (sources === "with stale") {
      await index.put({ id: "another", markdown: "ordinary" });
      await store.idle();
      await store.optimize();
      const after = await store["fragments"](name);
      assert.ok(before.length && before.every((f) => !after.some((g) => g.id === f.id)));
    }
    await index.remove("gone");
    await store.idle();
    const records = await store.removals();
    assert.ok(records.some((r) => r.fragments));
    for (const record of records) {
      delete record.exactFragments;
      if (sources === "without") delete record.fragments;
      else record.fragments = { [name]: before.map((f) => f.id) };
      await store["recordRemoval"](record);
    }
    assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
    assert.deepEqual(
      (await index.list()).documents.map((d) => d.id).sort(),
      sources === "without" ? ["kept"] : ["another", "kept"],
    );
    await index.close();
    await absent(dir, word);
  });
}

test("a gone source is done and a later patch-only file waits for its own erasure", async (t) => {
  const dir = await tempDir("gone-source");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { size: "number" },
  });
  const store = index.lanceStore!;
  const name = store.documentsTable;
  const word = "vanishingindigo";
  const note = (id: string) => ({
    id,
    markdown: id === "gone" ? word : "ordinary",
    fields: { size: 0 },
  });
  await index.put(note("initial"));
  await store.idle();
  await store.optimize();
  await index.put(note("gone"));
  await index.put([note("patched"), note("neighbour")]);
  const table = (await store["table"](name, "read"))!;
  const file = async (id: string) => {
    const [row] = await table
      .query()
      .where(`_row = 'part' AND id = '${id}'`)
      .select(["_rowid"])
      .toArray();
    return Number(BigInt(row._rowid) >> 32n);
  };
  const gone = await file("gone");
  const kept = await file("neighbour");
  assert.ok(kept > gone);
  await index.remove("gone");
  assert.ok((await store.removals()).some((r) => r.fragments?.[name]?.includes(gone)));
  assert.ok(!(await store["fragments"](name)).some((f) => f.id === gone));
  await index.patch(["patched"], { size: 1 });
  await store.idle();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 121000 });
  assert.equal((await index.finishRemoval()).complete, false);
  t.mock.timers.tick(121000);
  assert.deepEqual(await index.finishRemoval(), { complete: true });
  assert.equal(await file("neighbour"), kept);
  await index.close();
  await absent(dir, word);
});

test("a removal finishes where the index worker cannot start", async (t) => {
  const dir = await tempDir("no-worker");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(() => index.close());
  const word = "vanishingcobalt";
  await index.put([
    { id: "gone", markdown: word },
    { id: "stays", markdown: "a lantern" },
  ]);
  await index.lanceStore!.idle();
  const executable = process.execPath;
  process.execPath = executable + ".missing";
  t.after(() => {
    process.execPath = executable;
  });
  const warn = t.mock.method(console, "warn", () => {});
  await index.remove("gone");
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  await absent(dir, word);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal((await index.find({ words: "lantern" })).hits.length, 1);
});
