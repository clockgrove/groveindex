import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { connect, Index, VectorQuery } from "@lancedb/lancedb";
import { documentsTableName, LanceStore } from "../src/lance-store.ts";
import type { FilterTerm, Hit, Row, StoreQuery } from "../src/store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const SPACE = "words";
/** As many numbers as a small text model gives: an index that keeps a few bits of each needs them. */
const DIMENSION = 384;
const embedders = [
  { id: SPACE, revision: "1", dimension: DIMENSION },
  { id: "unused", revision: "1", dimension: 4 },
];
const fields = {
  group: "string",
  hundred: "string",
  ten: "string",
  two: "string",
  release: "version",
  near: "string",
} as const;

/** A direction of its own for each number, near those of its cluster. */
function vector(n: number): Float32Array {
  const near = (seed: number, i: number) => Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453;
  const part = (x: number) => x - Math.floor(x) - 0.5;
  return Float32Array.from(
    { length: DIMENSION },
    (_, i) => part(near((n % 50) + 1, i)) + 0.3 * part(near(n + 1000, i)),
  );
}

const row = (n: number): Row => ({
  key: `k${n}`,
  // A small collection of vectors that lie together, in a store with a large one.
  tree: n % 50 === 3 ? "small" : "t",
  id: `d${n}`,
  uri: `doc://${n}`,
  path: `${n}.md`,
  sha256: `h${n}`,
  view: "",
  viewKind: "text",
  text: `note ${n}`,
  vectors: { [SPACE]: vector(n) },
  // Neighbours in number are in different clusters, so these filters match vectors all over the space.
  fields: {
    group: String(n % 100),
    hundred: String(n % 101),
    ten: String(n % 1009),
    two: String(n % 10007),
    release: String(n % 12),
    // This one matches vectors that lie together.
    near: String(n % 50),
  },
});
const rows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => row(from + i));

async function setUp(t: TestContext) {
  const dir = await tempDir("vector-index");
  const store = await LanceStore.open(dir, { embedders, fields });
  t.after(async () => {
    store.close();
    await cleanup(dir);
  });
  const rowsName = documentsTableName(embedders);
  /** What the index of a space holds, or undefined with none. */
  const stats = async (space: string) => {
    const db = await connect(dir);
    const table = await db.openTable(rowsName);
    try {
      const index = (await table.listIndices()).find((i) =>
        i.columns.some((c) => c.startsWith(`vec_${space}`)),
      );
      return index && (await table.indexStats(index.name));
    } finally {
      table.close();
      db.close();
    }
  };
  const covered = async (space: string) => (await stats(space))?.numIndexedRows;
  const parts = async (space: string) => (await stats(space))?.numIndices ?? 0;
  const rebuild = async (space: string) => {
    const db = await connect(dir);
    const table = await db.openTable(rowsName);
    const { columns } = (await table.listIndices()).find((i) =>
      i.columns.some((c) => c.startsWith(`vec_${space}`)),
    )!;
    const config = Index.ivfRq({ distanceType: "cosine" });
    await table.createIndex(columns[0]!, { config, replace: true });
    table.close();
    db.close();
  };
  const nearest = async (n: number, limit: number, filter?: FilterTerm[]) =>
    (await store.query({ vector: { space: SPACE, value: vector(n) }, limit, filter })).map(
      ({ row }) => row,
    );
  return { store, covered, parts, rebuild, nearest };
}

const cosine = (a: Float32Array, b: Float32Array) => {
  const dot = a.reduce((sum, x, i) => sum + x * (b[i] as number), 0);
  return dot / Math.hypot(...a) / Math.hypot(...b);
};

/** The keys of the rows nearest a vector, comparing every one of `among`. */
function exactly(asked: Float32Array, limit: number, among: number[], of = vector): string[] {
  return among
    .map((k) => ({ k, score: cosine(of(k), asked) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ k }) => `k${k}`);
}

const expected = (n: number, limit: number, among: number[]) => exactly(vector(n), limit, among);

/** How much lower than the true last row of an answer a returned row may score, in cosine. */
const NEAR_TIE = 0.001;
/** The same for rows made up to lie closer together than those of a real model do. */
const MADE_UP_NEAR_TIE = 0.005;

/**
 * What a search through the vector index promises. It compares scores, and not keys with those of
 * the true first rows: the index keeps a few bits of each vector, and of rows that are almost
 * equally near it may return one in place of another. So every row is one of `among`, none comes
 * twice, as many come as are asked for or match, each carries its true score, and none scores
 * lower than the true last one by more than `margin`.
 */
function assertNearest(
  hits: Hit[],
  asked: Float32Array,
  limit: number,
  among: number[],
  of = vector,
  margin = MADE_UP_NEAR_TIE,
): void {
  const matching = new Set(among.map((k) => `k${k}`));
  const keys = hits.map(({ row }) => row.key);
  assert.deepEqual(
    keys.filter((key) => !matching.has(key)),
    [],
    "every row matches",
  );
  assert.equal(new Set(keys).size, keys.length, "no row twice");
  assert.equal(keys.length, Math.min(limit, among.length), "as many as asked for, or as match");
  const scores = among.map((k) => cosine(of(k), asked)).sort((a, b) => b - a);
  for (const { row, score } of hits) {
    const own = cosine(of(Number(row.key.slice(1))), asked);
    assert.ok(Math.abs(score - own) < 1e-5, `the score of ${row.key}`);
    assert.ok(
      own >= (scores[keys.length - 1] as number) - margin,
      `${row.key} is among the nearest`,
    );
  }
}

test("documents without a vector are added beside a vector index", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered, parts, rebuild } = await setUp(t);
  const plain = (n: number): Row => ({ ...row(n), vectors: {} });
  // Many copies of one picture leave a group of the index empty, and LanceDB alone then fails each time.
  const copy = (n: number): Row => ({ ...row(n), vectors: { [SPACE]: vector(1) } });
  await store.upsert(Array.from({ length: 20_500 }, (_, n) => (n % 2 ? copy(n) : plain(n))));
  await store.optimize();
  assert.ok(await covered(SPACE));
  // As a run leaves it that stops right after building the index.
  await rebuild(SPACE);
  for (let n = 20_500; n < 20_540; n++) {
    await store.upsert([plain(n)]);
    await store.optimize();
  }
  assert.ok((await parts(SPACE)) <= 34, "small writes do not pile up in the index");
  // A save can also write no part of a document at all, only what is recorded of one.
  const source = { tree: "t", path: "1.md", origin: "o", version: "2", sha256: "h1", meta: "" };
  await store.batch(async () => {
    await store.putSources([source]);
    await store.recordBuiltFrom("t", { head: "h", at: "now" });
  });
  await store.erase({ now: true });
  await store.optimize();
  assert.deepEqual(await store.sourcesByPaths("t", ["1.md"]), [source]);
  assert.equal((await store.query({ text: "20503", limit: 5 }))[0]?.row.key, "k20503");
});

test("a search through a vector index gives the nearest rows their true scores, whatever a filter or a kind keeps", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered } = await setUp(t);
  // One row in 200 is of another kind.
  const kind = (n: number) => (n % 200 ? "text" : "audio");
  const all = Array.from({ length: 12_000 }, (_, n) => n);
  await store.batch(async () => {
    await store.upsert(rows(0, all.length).map((r, n) => ({ ...r, viewKind: kind(n) }) as Row));
    await store.optimize();
  });
  assert.equal(await covered(SPACE), all.length);
  const refine = t.mock.method(VectorQuery.prototype, "refineFactor");
  const asked = vector(42);
  for (const [query, limit, matches] of [
    [{}, 10, () => true],
    [{ kinds: ["text"] }, 10, (n: number) => kind(n) === "text"],
    [{ filter: [{ field: "near", op: "=", value: "42" }] }, 10, (n: number) => n % 50 === 42],
    // Fewer rows of the kind than asked for: each has its score.
    [{ kinds: ["audio"] }, 100, (n: number) => kind(n) === "audio"],
  ] as [Pick<StoreQuery, "filter" | "kinds">, number, (n: number) => boolean][]) {
    const hits = await store.query({ vector: { space: SPACE, value: asked }, limit, ...query });
    assertNearest(hits, asked, limit, all.filter(matches));
  }
  // Without the second look at whole vectors, a score is only the index's estimate.
  refine.mock.mockImplementation(function (this: VectorQuery) {
    return this;
  });
  const estimated = await store.query({ vector: { space: SPACE, value: asked }, limit: 10 });
  assert.throws(() => assertNearest(estimated, asked, 10, all), /the score of/);
});

/** The vectors of 10,240 captions of photos: the first 600 are about one thing, so they lie together. */
async function captions(): Promise<{
  of: (n: number) => Float32Array;
  count: number;
  topic: number;
}> {
  const bytes = await readFile(new URL("./fixtures/vectors/captions-384.i8", import.meta.url));
  const numbers = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const of = (n: number) => Float32Array.from(numbers.subarray(n * DIMENSION, (n + 1) * DIMENSION));
  return { of, count: numbers.length / DIMENSION, topic: 600 };
}

test("a filter whose matches lie together finds the first ten of them among real vectors", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered } = await setUp(t);
  const { of, count, topic } = await captions();
  const all = Array.from({ length: count }, (_, n) => n);
  await store.batch(async () => {
    await store.upsert(
      all.map((n) => ({
        ...row(n),
        vectors: { [SPACE]: of(n) },
        fields: { ...row(n).fields, near: n < topic ? "topic" : "other" },
      })),
    );
    await store.optimize();
  });
  assert.equal(await covered(SPACE), count);
  const among = all.slice(0, topic);
  let [found, wanted] = [0, 0];
  for (let k = 0; k < 40; k++) {
    // Questions from all over, half of them from the topic.
    const asked = of(k % 2 ? k * 7 : topic + k * 211);
    const hits = await store.query({
      vector: { space: SPACE, value: asked },
      limit: 10,
      filter: [{ field: "near", op: "=", value: "topic" }],
    });
    assertNearest(hits, asked, 10, among, of, NEAR_TIE);
    const keys = new Set(hits.map(({ row }) => row.key));
    const exact = exactly(asked, 10, among, of);
    wanted += exact.length;
    found += exact.filter((key) => keys.has(key)).length;
  }
  // The same keys as comparing every vector, which vectors that are not made up allow.
  assert.ok(found >= 0.995 * wanted, `${found} of ${wanted}`);
});

test("a filter that few rows match finds the nearest of them past a vector index", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered, nearest } = await setUp(t);
  const all = Array.from({ length: 20_000 }, (_, n) => n);
  await store.batch(async () => {
    await store.upsert(rows(0, all.length));
    await store.optimize();
  });
  assert.equal(await covered(SPACE), all.length);
  // About 1%, 0.1% and 0.01% of the rows.
  for (const [field, of] of [
    ["hundred", 101],
    ["ten", 1009],
    ["two", 10007],
  ] as const) {
    let [found, wanted] = [0, 0];
    for (let k = 0; k < 40; k++) {
      const value = (k * 37) % of;
      const exact = expected(
        k * 451,
        10,
        all.filter((n) => n % of === value),
      );
      const got = await nearest(k * 451, 10, [{ field, op: "=", value: String(value) }]);
      const keys = new Set(got.map(({ key }) => key));
      wanted += exact.length;
      found += exact.filter((key) => keys.has(key)).length;
    }
    assert.equal(found, wanted, field);
  }
});

test("a filter whose matches lie together finds the nearest of them from anywhere", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered } = await setUp(t);
  // Enough groups that a search of only the likely ones misses some.
  const all = Array.from({ length: 100_000 }, (_, n) => n);
  await store.batch(async () => {
    for (let n = 0; n < all.length; n += 10_000) await store.upsert(rows(n, n + 10_000));
    await store.optimize();
  });
  assert.equal(await covered(SPACE), all.length);
  for (let k = 0; k < 40; k++) {
    const near = (k * 7 + 3) % 50;
    // A key that is limited to a collection searches with the second of these.
    for (const [limit, term, matches] of [
      [10, { field: "near", op: "=", value: String(near) }, (n: number) => n % 50 === near],
      [10, { field: "tree", op: "=", value: "small" }, (n: number) => n % 50 === 3],
      // Fewer matches than asked for: each still needs its score.
      [100, { field: "two", op: "=", value: String(k) }, (n: number) => n % 10007 === k],
    ] as const) {
      const asked = vector(k * 451);
      const hits = await store.query({
        vector: { space: SPACE, value: asked },
        limit,
        filter: [term],
      });
      // These rows are made up to be almost equally near, so which of them come is not fixed.
      assertNearest(hits, asked, limit, all.filter(matches));
    }
  }
});

test("a large collection gets a vector index, and searches miss no new or filtered row", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered, nearest } = await setUp(t);
  await store.upsert(rows(0, 5_000));
  await store.optimize();
  assert.equal(await covered(SPACE), undefined, "a small collection has none");

  await store.batch(async () => {
    await store.upsert(rows(5_000, 11_000));
    await store.optimize();
  });
  assert.equal(await covered(SPACE), 11_000);
  assert.equal(await covered("unused"), undefined, "a space with no vectors has none");
  const all = Array.from({ length: 11_000 }, (_, i) => i);
  for (const n of [7, 4_321, 10_999]) {
    const value = vector(n);
    assertNearest(
      await store.query({ vector: { space: SPACE, value }, limit: 10 }),
      value,
      10,
      all,
    );
  }

  const inGroup = await nearest(42, 100, [{ field: "group", op: "=", value: "77" }]);
  assert.equal(inGroup.length, 100, "a narrow filter still fills the limit");
  assert.ok(inGroup.every((r) => r.fields.group === "77"));
  assert.deepEqual(
    (await nearest(42, 5, [{ field: "id", op: "=", value: "d900" }])).map(({ key }) => key),
    ["k900"],
  );

  await store.upsert(rows(11_000, 11_001));
  assert.equal((await nearest(11_000, 1))[0]?.key, "k11000", "found before the index covers it");
  await store.remove(["k7"]);
  assert.ok(!(await nearest(7, 10)).some(({ key }) => key === "k7"));

  const building = store.batch(async () => {
    await store.upsert(rows(11_001, 15_000));
    await store.optimize();
  });
  let done = false;
  const finished = building.finally(() => {
    done = true;
  });
  do assert.equal((await nearest(4_321, 1))[0]?.key, "k4321");
  while (!done);
  await finished;
  assert.equal(await covered(SPACE), 14_999, "the index caught up");
  assert.equal((await nearest(14_000, 1))[0]?.key, "k14000");
});

test("a store whose indexes cannot be loaded ahead still warms, writes and searches", {
  timeout: 120_000,
}, async (t) => {
  const { store } = await setUp(t);
  const write = (from: number, to: number) =>
    store.batch(async () => {
      await store.upsert(rows(from, to));
      await store.optimize();
    });
  await write(0, 300);
  const dir = await tempDir("prewarm");
  t.after(() => cleanup(dir));
  const table = await (await connect(dir)).createTable("any", [{ n: 1 }]);
  const failing = t.mock.method(Object.getPrototypeOf(table), "prewarmIndex", async () => {
    throw new Error("not loaded");
  });
  await store.warm();
  assert.equal(failing.mock.callCount(), 1);
  await write(300, 1_500);
  assert.equal((await store.query({ text: "note 1234", limit: 5 })).length, 5);
});
