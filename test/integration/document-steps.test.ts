import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { updateIndexes } from "../../src/lance-store/indexes.ts";
import { FRAGMENT_ROWS } from "../../src/lance-store/compact.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { UpkeepWork } from "../../src/telemetry.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

async function fixture(t: TestContext, count = 1) {
  const dir = await tempDir("document-steps");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(16),
    fields: { size: "number" },
  });
  t.after(() => index.close());
  const store = index.lanceStore!;
  const ids = Array.from({ length: count }, (_, i) => String(i));
  await index.put(ids.map((id) => ({ id, markdown: "cobalt lantern " + id, fields: { size: 0 } })));
  await store.idle();
  await store.optimize();
  const name = store.documentsTable;
  const table = (await store["table"](name, "read"))!;
  const [row] = await store.sources("default");
  const add = (from: number, n: number) =>
    store.putSources(
      Array.from({ length: n }, (_, i) => ({ ...row!, tree: "bulk", path: String(from + i) })),
    );
  const work: UpkeepWork[] = [];
  store.onUpkeep = (_, did) => work.push(...did.filter((w) => w.table === name));
  const look = async () => {
    store["lookDue"] = true;
    store.upkeepSoon();
    await store.idle();
  };
  const shape = async () => {
    const files = await store["fragments"](name);
    assert.ok(files.every((f) => f.rows <= FRAGMENT_ROWS));
    assert.ok(files.filter((f) => f.rows - f.deleted < FRAGMENT_ROWS / 2).length <= 1);
  };
  return { dir, index, store, table, ids, add, work, look, shape, name };
}

test("background optimization never compacts documents and explicit compaction holds the lock", async (t) => {
  const { dir, store, table, add } = await fixture(t);
  const optimize = table.optimize.bind(table);
  let explicit = false,
    background = 0,
    merges = 0;
  t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
    if (!explicit) {
      assert.deepEqual(options?.compactionOptions, { targetRowsPerFragment: 1, maxSourceRows: 1 });
      background++;
    } else if (options?.compactionOptions?.targetRowsPerFragment !== 1) {
      merges++;
      assert.equal(tryLock(dir, "step"), undefined);
    }
    return optimize(options);
  });
  await add(0, 600);
  store["untidy"] = true;
  await store["tend"]();
  assert.ok(background > 0);
  // Exercise the same entry point used in the child, where the parent spy cannot see it.
  const before = background;
  await updateIndexes(store["m"].lancedb, table, "--refresh");
  assert.equal(background, before + 1);
  explicit = true;
  await store.optimize();
  assert.equal(merges, 1);
});

test("one thousand single saves stay bounded and pressure merges before indexing", async (t) => {
  const { store, table, work, add, shape, look } = await fixture(t);
  let saves = 0;
  let early = false;
  for (let i = 0; i < 1000; i++) {
    await add(i, 1);
    saves++;
    const { fragmentStats, numRows } = await table.stats();
    assert.ok(fragmentStats.numFragments <= (2 * numRows) / FRAGMENT_ROWS + 64 + saves);
    store.upkeepSoon();
    await store.idle();
    if (work.some((w) => w.kind === "merge")) {
      if (i < 100) {
        early = true;
        assert.ok(!work.some((w) => w.kind === "indexes"));
        for (const { name } of await table.listIndices())
          assert.ok((await table.indexStats(name))!.numUnindexedRows > 0);
      }
      saves = 0;
      work.length = 0;
    }
    assert.ok(
      (await table.stats()).fragmentStats.numFragments <= (2 * numRows) / FRAGMENT_ROWS + 64,
    );
  }
  assert.ok(early);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 121000 });
  await look();
  await shape();
  assert.equal(await table.countRows("tree = 'bulk'"), 1000);
});

test("three neighbours with 11 percent replaced keep their ids until more than half is replaced", async (t) => {
  const { store, table, add, look, shape, name } = await fixture(t);
  for (let i = 0; i < 3; i++) await add(i * FRAGMENT_ROWS, FRAGMENT_ROWS);
  const originals = (await store["fragments"](name))
    .filter((f) => f.rows === FRAGMENT_ROWS)
    .map((f) => f.id);
  assert.equal(originals.length, 3);
  for (let i = 0; i < 3; i++) await add(i * FRAGMENT_ROWS, 910);
  await look();
  await shape();
  const remaining = async () =>
    (await store["fragments"](name)).filter((f) => originals.includes(f.id));
  assert.deepEqual(
    (await remaining()).map((f) => f.deleted),
    [910, 910, 910],
  );
  for (let i = 0; i < 3; i++) await add(i * FRAGMENT_ROWS + 910, 4000);
  await look();
  await shape();
  assert.ok((await remaining()).length <= 1);
  assert.equal(await table.countRows("tree = 'bulk'"), 3 * FRAGMENT_ROWS);
});

test("20,000 rows split with first-try patches of 100 between moves and stable searches", async (t) => {
  const { dir, store, index, table, ids, add, work, shape, look } = await fixture(t, 100);
  await add(0, 20000);
  assert.equal((await table.stats()).fragmentStats.lengths.max, 20000);
  const ledger = await store.ledger(true);
  const space = store.layout.spaces[0]!.id;
  const value = (await store.query({ vectors: true, limit: 1 }))[0]!.row.vectors![space]!;
  const rowsPerPatch = await table.countRows("tree = 'default' AND _row IN ('part', 'document')");
  const search = async () => {
    for (const q of [
      { text: "lantern" },
      { filter: [{ field: "size", op: ">=" as const, value: 0 }] },
      { vector: { space, value } },
    ]) {
      const hits = await store.query({ ...q, limit: 1000 });
      assert.deepEqual([...new Set(hits.map((h) => h.row.id))].sort(), ids.slice().sort());
    }
  };
  await search();
  const order: string[] = [];
  const merge = table.mergeInsert.bind(table);
  t.mock.method(table, "mergeInsert", (...args: Parameters<typeof merge>) => {
    order.push("patch");
    return merge(...args);
  });
  const patches: Promise<unknown>[] = [];
  const update = table.update.bind(table);
  let moves = 0;
  t.mock.method(table, "update", async (options: Parameters<typeof update>[0]) => {
    assert.equal(tryLock(dir, "step"), undefined);
    order.push("move");
    if (++moves <= 3) {
      patches.push(index.patch(ids, { size: moves }).then((r) => assert.equal(r.patched, 100)));
      await until(async () => ledger.waiting().some((r) => r.kind === "patch"));
    }
    const before = await table.version();
    const result = await update(options);
    assert.equal(result.version, before + 1);
    assert.ok(result.rowsUpdated > 0 && result.rowsUpdated <= FRAGMENT_ROWS);
    for (const { name } of await table.listIndices()) {
      const stats = (await table.indexStats(name))!;
      assert.ok(stats.numUnindexedRows <= 500 + FRAGMENT_ROWS + rowsPerPatch * patches.length);
    }
    await search();
    return result;
  });
  await look();
  await Promise.all(patches);
  await store.idle();
  // Each patch takes two save batches (64 and 36). Neither commit is retried.
  assert.equal(patches.length, 3);
  assert.equal(order.filter((x) => x === "patch").length, 6);
  const starts = order.flatMap((kind, i) => (kind === "move" ? [i] : []));
  for (const start of starts.slice(0, 3)) assert.equal(order[start + 1], "patch");
  assert.ok(!work.some((w) => w.failed), JSON.stringify(work));
  const steps = work.filter((w) => w.kind === "merge");
  assert.equal(steps.length, moves);
  assert.ok(steps.every((s) => s.ms > 0 && s.startedAt));
  await search();
  await shape();
  assert.equal(await table.countRows("tree = 'bulk'"), 20000);
});

test("a failed move reports its text and leaves the same files for a later look", async (t) => {
  const { store, table, add, look, work } = await fixture(t);
  await add(0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 121000 });
  const failure = t.mock.method(table, "update", async () => {
    store.upkeepSoon();
    throw new Error("Retryable commit conflict during move");
  });
  await look();
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(work.find((w) => w.failed)?.message, "Retryable commit conflict during move");
  failure.mock.restore();
  await look();
  assert.equal((await table.stats()).fragmentStats.numFragments, 1);
});
