import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Index, Query } from "@lancedb/lancedb";
import { arrowTable } from "../src/arrow-table.ts";
import { compact } from "../src/lance-store/compact.ts";
import { LanceStore } from "../src/lance-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { sha256Hex } from "../src/source.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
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
  /** What the write itself reads beside its lookup, in the middle one of five. */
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
