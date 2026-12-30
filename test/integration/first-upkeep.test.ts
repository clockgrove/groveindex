import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LanceStore, type LanceStoreOptions } from "../../src/lance-store.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Row } from "../../src/store.ts";
import type { UpkeepWork } from "../../src/telemetry.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

async function program(t: TestContext, dir: string, o: Partial<LanceStoreOptions> = {}) {
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {}, ...o });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  return { index, store };
}

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/**
 * A folder whose last program was killed: `rows` rows of `words` words each wait outside the
 * indexes, and a file is there that no version names. Answers the next program on it.
 */
async function killed(
  t: TestContext,
  { rows, words, ...o }: { rows: number; words: number } & Partial<LanceStoreOptions>,
) {
  const dir = await tempDir("first-upkeep");
  cleanupLast(t, dir);
  const before = await program(t, dir);
  await before.index.put(note("first"));
  await before.store.optimize();
  const [hit] = await before.store.query({ vectors: true, limit: 1 });
  await before.store.upsert(
    Array.from({ length: rows }, (_, i) => ({
      ...(hit!.row as Row),
      key: `bulk-${i}`,
      id: `bulk-${i}`,
      path: `bulk-${i}`,
      tree: "bulk",
      searchText: Array.from({ length: words }, (_, j) => `w${(i * 31 + j * j * 7) % 50_000}`).join(
        " ",
      ),
    })),
  );
  await before.index.close();

  const next = await program(t, dir, o);
  const { rowsName } = next.store["layout"];
  const stray = join(dir, `${rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  await writeFile(stray, "cut off");
  const table = (await next.store["table"](rowsName, "read"))!;
  const outside = async () => {
    const text = (await table.listIndices()).find(({ columns }) => columns[0] === "_searchText")!;
    return (await table.indexStats(text.name))!.numUnindexedRows;
  };
  assert.ok((await outside()) >= rows);
  const told: UpkeepWork[][] = [];
  next.store.onUpkeep = (_ms, work) => told.push(work);
  return { ...next, dir, rowsName, stray, table, outside, told };
}

test("a new table packs its batches before the first text index refresh", async (t) => {
  const dir = await tempDir("first-batches");
  cleanupLast(t, dir);
  const { index, store } = await program(t, dir);
  const pending = t.mock.method(store, "upkeepSoon", () => {});
  await index.put(Array.from({ length: 192 }, (_, i) => note(String(i))));
  pending.mock.restore();
  const table = (await store["table"](store.documentsTable, "read"))!;
  const text = (await table.listIndices()).find(({ columns }) => columns[0] === "_searchText")!;
  const stats = () => table.indexStats(text.name);
  assert.equal((await stats())?.numIndexedRows, 0);
  assert.ok((await table.stats()).fragmentStats.numFragments > 1);
  const optimize = table.optimize.bind(table);
  const files: number[] = [];
  const reported: UpkeepWork[] = [];
  store.onUpkeep = (_, work) =>
    reported.push(...work.filter((w) => w.table === store.documentsTable));
  t.mock.method(table, "optimize", async (...args: Parameters<typeof optimize>) => {
    files.push((await table.stats()).fragmentStats.numFragments);
    return optimize(...args);
  });
  store.upkeepSoon();
  await store.idle();
  assert.equal(files[0], 1);
  const [refresh, move] = reported;
  assert.equal(refresh?.kind, "indexes");
  assert.equal(move?.kind, "merge");
  assert.ok(move.startedAt && refresh.startedAt && move.startedAt <= refresh.startedAt);
  assert.ok(move.ms > 0);
  assert.equal((await stats())?.numUnindexedRows, 0);
});

for (const low of [false, true])
  test(`a save that comes while a program's first upkeep writes the indexes is answered before that ends${low ? ", also on a disk that is almost full" : ""}`, {
    timeout: 120_000,
  }, async (t) => {
    let free = Number.MAX_SAFE_INTEGER;
    // Enough rows that LanceDB takes many times as long for them as a save takes.
    const { index, store, dir, rowsName, stray, table, outside, told } = await killed(t, {
      rows: 8000,
      words: 300,
      freeBytes: async () => free,
    });
    if (low) {
      free = (await store["measured"]()).table;
      assert.equal((await store.disk())?.low, true);
      // A larger save was refused.
      store["short"] = true;
    }
    const waiting = await outside();
    const optimize = table.optimize.bind(table);
    /** The rows each call found outside the text index, and whether the saves waited for it. */
    const calls: { rows: number; locked: boolean; stray: boolean }[] = [];
    const ended: string[] = [];
    let saving: Promise<unknown> | undefined;
    t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
      const lock = tryLock(dir, "step");
      lock?.release();
      calls.push({ rows: await outside(), locked: !lock, stray: existsSync(stray) });
      const work = optimize(o).finally(() => ended.push("indexes"));
      saving ??= index.put(note("beside")).then(() => ended.push("save"));
      return work;
    });
    await store.optimize();
    await saving;

    assert.deepEqual(ended.slice(0, 2), ["save", "indexes"]);
    assert.deepEqual(calls[0], { rows: waiting, locked: false, stray: true });
    // Under the lock it takes in the save that came between, and deletes what no version names.
    const { rows, ...second } = calls[1]!;
    assert.deepEqual(second, { locked: true, stray: true });
    assert.ok(rows < 10, `${rows} rows, and one save's are few`);
    assert.ok(!existsSync(stray));
    assert.equal(await outside(), 0);
    assert.equal((await index.get({ id: "beside" }))?.id, "beside");
    // Both halves are one upkeep, which is told of once.
    assert.equal(told.length, 1);
    const own = told[0]!.filter(({ table, behind }) => table === rowsName && behind);
    assert.deepEqual(
      own.map(({ behind }) => behind),
      [waiting, rows],
    );
  });

test("a first upkeep that only a refused save makes due leaves no backlog to its hold of the step lock", {
  timeout: 120_000,
}, async (t) => {
  let free = Number.MAX_SAFE_INTEGER;
  const { store, dir, stray, table, outside } = await killed(t, {
    rows: 100,
    words: 5,
    freeBytes: async () => free,
  });
  free = (await store["measured"]()).table;
  assert.equal((await store.disk())?.low, true);
  assert.equal(await store["behindIndex"](), undefined);
  assert.equal(await store["behindCache"](), undefined);
  store["short"] = true;
  const waiting = await outside();
  const optimize = table.optimize.bind(table);
  const calls: { rows: number; locked: boolean }[] = [];
  t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
    const lock = tryLock(dir, "step");
    lock?.release();
    calls.push({ rows: await outside(), locked: !lock });
    return optimize(o);
  });
  store.upkeepSoon();
  await store.idle();
  assert.deepEqual(calls.slice(0, 2), [
    { rows: waiting, locked: false },
    { rows: 0, locked: true },
  ]);
  assert.ok(!existsSync(stray));
});

/** Has the first call of the vector cache's `optimize`, or each one, fail like this. */
async function failCache(t: TestContext, store: LanceStore, message: string, once: boolean) {
  const cache = (await store["table"]("vectors", "read"))!;
  const failing = t.mock.method(cache, "optimize", async () => {
    if (once) failing.mock.restore();
    throw new Error(message);
  });
}

test("a first upkeep that fails on the vector cache still deletes what a killed program left of the documents", {
  timeout: 120_000,
}, async (t) => {
  const { store, stray, outside } = await killed(t, { rows: 600, words: 5 });
  await failCache(t, store, "No space left on device", false);
  await assert.rejects(store.optimize(), /No space left/);
  assert.ok(!existsSync(stray));
  assert.equal(await outside(), 0);
});

test("a first upkeep that loses to a save on the vector cache alone still deletes what a killed program left", {
  timeout: 120_000,
}, async (t) => {
  const { store, stray, outside } = await killed(t, { rows: 600, words: 5 });
  await failCache(t, store, "Retryable commit conflict for version 9", true);
  // Due for the documents' rows only, which wait no more once the cache's turn comes.
  store.upkeepSoon();
  await store.idle();
  assert.ok(!existsSync(stray));
  assert.equal(await outside(), 0);
  assert.equal(store["lostUpkeep"], false);
});

test("a first upkeep that loses to a save tries again beside the saves, and in the end under the step lock", {
  timeout: 120_000,
}, async (t) => {
  for (const losses of [2, 3]) {
    const { store, dir, stray, table, outside } = await killed(t, { rows: 600, words: 5 });
    const waiting = await outside();
    const optimize = table.optimize.bind(table);
    const calls: { rows: number; locked: boolean }[] = [];
    t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
      const lock = tryLock(dir, "step");
      lock?.release();
      calls.push({ rows: await outside(), locked: !lock });
      if (calls.length <= losses) throw new Error("Retryable commit conflict for version 9");
      return optimize(o);
    });
    store.upkeepSoon();
    await store.idle();
    const beside = { rows: waiting, locked: false };
    assert.deepEqual(calls.slice(0, 4), [
      beside,
      beside,
      beside,
      // Saves that never stop winning do not put the deletion off.
      { rows: losses === 3 ? waiting : 0, locked: true },
    ]);
    assert.ok(!existsSync(stray));
    assert.equal(await outside(), 0);
  }
});

test("a first upkeep that loses to a save and cannot count the rows left tries again beside the saves, and says why", {
  timeout: 120_000,
}, async (t) => {
  const { store, dir, rowsName, stray, table, outside, told } = await killed(t, {
    rows: 600,
    words: 5,
  });
  const waiting = await outside();
  const optimize = table.optimize.bind(table);
  const calls: { rows: number; locked: boolean }[] = [];
  t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
    const lock = tryLock(dir, "step");
    lock?.release();
    calls.push({ rows: await outside(), locked: !lock });
    if (calls.length > 1) return optimize(o);
    const unread = t.mock.method(table, "indexStats", async () => {
      unread.mock.restore();
      throw Object.assign(new Error("read of a secret note failed"), { code: "EIO" });
    });
    throw new Error("Retryable commit conflict for version 9");
  });
  store.upkeepSoon();
  await store.idle();
  assert.deepEqual(calls.slice(0, 3), [
    { rows: waiting, locked: false },
    { rows: waiting, locked: false },
    { rows: 0, locked: true },
  ]);
  assert.ok(!existsSync(stray));
  const [lost, uncounted, done] = told[0]!.filter(({ table }) => table === rowsName);
  assert.equal(lost!.failed, true);
  assert.equal(lost!.failure, undefined);
  assert.equal(uncounted!.behind, undefined);
  assert.equal(uncounted!.failure?.kind, "EIO");
  assert.ok(!JSON.stringify(uncounted).includes("secret"));
  assert.equal(done!.failed, undefined);
});
