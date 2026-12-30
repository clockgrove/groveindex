import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Index, Query } from "@lancedb/lancedb";
import { arrowTable } from "../../src/arrow-table.ts";
import { compact } from "../../src/lance-store/compact.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import * as lancedb from "@lancedb/lancedb";

const EMBEDDER = "/default/scripted@1";
let made = 0;
const vectors = (count: number) =>
  Array.from({ length: count }, () => ({
    sha256: sha256Hex(`content ${made++}`),
    view: "#text",
    vec: Float32Array.of(made, 1),
  }));

/** The bytes this process has asked the system for. */
const bytesRead = () => Number(/^rchar: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))![1]);

/** A folder whose vector cache holds this many vectors, all of them in its indexes. */
async function filled(t: TestContext, rows: number) {
  const dir = await tempDir("cache-reads");
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  cleanupLast(t, dir);
  t.after(() => store.close());
  const cache = (await store["table"]("vectors", "write"))!;
  const records = vectors(rows).map((vector) => ({ ...vector, embedder: EMBEDDER }));
  await cache.add(await arrowTable(lancedb, records, await cache.schema()));
  for (const column of ["embedder", "sha256"])
    await cache.createIndex(column, { config: Index.btree() });
  // The first write of a program also reads the folder's format.
  await store.cacheVectors(EMBEDDER, vectors(1));
  return { store, cache, dir };
}

test("a write of new vectors reads as much of a large vector cache as of a small one", {
  skip: process.platform !== "linux" && "the bytes a process reads are counted by Linux alone",
}, async (t) => {
  /** What the middle one of five writes reads beside its lookup, which the next test counts too. */
  const costs = async (rows: number) => {
    const { store } = await filled(t, rows);
    let lookup = 0;
    const { toArray } = Query.prototype;
    const queries = t.mock.method(Query.prototype, "toArray", async function (this: Query) {
      const before = bytesRead();
      try {
        return await toArray.call(this);
      } finally {
        lookup += bytesRead() - before;
      }
    });
    const writes: number[] = [];
    for (let i = 0; i < 5; i++) {
      lookup = 0;
      const before = bytesRead();
      await store.cacheVectors(EMBEDDER, vectors(8));
      writes.push(bytesRead() - before - lookup);
    }
    // Each write looked its keys up once.
    assert.equal(queries.mock.callCount(), 5);
    queries.mock.restore();
    return writes.sort((a, b) => a - b)[2]!;
  };
  const [small, large] = [await costs(20_000), await costs(80_000)];
  t.diagnostic(`${small} bytes at 20,000 rows, ${large} at 80,000`);
  // The number of a file or a version can have a digit more.
  assert.ok(large <= small + 1024, `${large} bytes at 80,000 rows, ${small} at 20,000`);
});

test("a cache that grows before any document is committed is read no more at each write", {
  skip: process.platform !== "linux" && "the bytes a process reads are counted by Linux alone",
  timeout: 300_000,
}, async (t) => {
  /** The rows that wait outside the indexes at the end, and all that a write reads, its lookup too. */
  const costs = async (rows: number) => {
    // The indexes are made with the first rows, and the documents table never is.
    const { store, cache } = await filled(t, 100);
    await store.ledger(true);
    /** Writes as a step does, and waits for the upkeep that this makes due. */
    const write = async (count: number) => {
      const held = await store.hold();
      const before = bytesRead();
      await store.cacheVectors(EMBEDDER, vectors(count));
      const read = bytesRead() - before;
      await held.release();
      await store["idle"]();
      return read;
    };
    const outside = async () => {
      const [index] = await cache.listIndices();
      return (await cache.indexStats(index!.name))!.numUnindexedRows;
    };
    for (let i = 0; i < 10; i++) await write(rows / 10);
    const left = await outside();
    assert.ok(left <= 500, `${left} rows outside the indexes at ${rows}`);
    // As many as the upkeep leaves there, less those that are written below.
    if (left < 450) await write(450 - left);
    // What a lookup reads by the index is in memory after this: the rest is the scan of those rows.
    await store.cachedVectors(EMBEDDER, vectors(500));
    const writes: number[] = [];
    for (let i = 0; i < 5; i++) writes.push(await write(8));
    assert.ok((await outside()) >= 450);
    return writes.sort((a, b) => a - b)[2]!;
  };
  const [small, large] = [await costs(20_000), await costs(80_000)];
  t.diagnostic(`${small} bytes at 20,000 rows, ${large} at 80,000`);
  // The scan is of 450 to 500 rows at both sizes, in one file more or less.
  assert.ok(large <= small + 16_384, `${large} bytes at 80,000 rows, ${small} at 20,000`);
});

test("a lookup in the vector cache goes through its index", async (t) => {
  const { store, cache } = await filled(t, 20_000);
  const plans: string[] = [];
  const { toArray } = Query.prototype;
  t.mock.method(Query.prototype, "toArray", async function (this: Query) {
    plans.push(await this.explainPlan(true));
    return toArray.call(this);
  });
  const mine = vectors(2);
  await store.cacheVectors(EMBEDDER, mine);
  assert.equal((await store.cachedVectors(EMBEDDER, mine)).length, 2);
  assert.equal(plans.length, 2);
  for (const plan of plans) assert.match(plan, /ScalarIndexQuery/);
  assert.equal(await cache.countRows(), 20_003);
});

test("the upkeep keeps few vectors outside the indexes of a large cache", async (t) => {
  const { store, cache } = await filled(t, 20_000);
  const outside = async () =>
    Promise.all(
      (await cache.listIndices()).map(
        async ({ name }) => (await cache.indexStats(name))!.numUnindexedRows,
      ),
    );
  const upkeep = () => compact(cache, store["folderOf"]("vectors"), 0, true);
  await store.cacheVectors(EMBEDDER, vectors(499));
  await upkeep();
  assert.deepEqual(await outside(), [500, 500]);
  await store.cacheVectors(EMBEDDER, vectors(1));
  const { fragmentStats } = await cache.stats();
  await upkeep();
  assert.deepEqual(await outside(), [0, 0]);
  // The vectors themselves stay where they are.
  assert.equal((await cache.stats()).fragmentStats.numFragments, fragmentStats.numFragments);
});
