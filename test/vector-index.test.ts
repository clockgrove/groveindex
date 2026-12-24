import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { connect, Index, VectorQuery } from "@lancedb/lancedb";
import { documentsTableName, LanceStore } from "../src/lance-store.ts";
import type { FilterTerm, Row, StoreQuery } from "../src/store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const SPACE = "words";
const embedders = [
  { id: SPACE, revision: "1", dimension: 16 },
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
    { length: 16 },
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
    const config = Index.ivfFlat({ distanceType: "cosine" });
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

/** The numbers of the rows nearest one of them, comparing every one. */
function expected(n: number, limit: number, among: number[]): string[] {
  const asked = vector(n);
  const cosine = (v: Float32Array) => {
    const dot = v.reduce((sum, x, i) => sum + x * (asked[i] as number), 0);
    return dot / Math.hypot(...v) / Math.hypot(...asked);
  };
  return among
    .map((k) => ({ k, score: cosine(vector(k)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ k }) => `k${k}`);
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

test("a search reads the nearest groups of a vector index, and all of it when a filter or a kind keeps few rows", {
  timeout: 120_000,
}, async (t) => {
  const { store, covered } = await setUp(t);
  // One row in 200 is of another kind.
  const some = rows(0, 12_000).map((r, n) => (n % 200 ? r : { ...r, viewKind: "audio" as const }));
  await store.batch(async () => {
    await store.upsert(some);
    await store.optimize();
  });
  assert.equal(await covered(SPACE), 12_000);
  const effort = t.mock.method(VectorQuery.prototype, "searchEffort");
  const read = async (query: Pick<StoreQuery, "filter" | "kinds">, limit = 10) => {
    effort.mock.resetCalls();
    const hits = await store.query({
      vector: { space: SPACE, value: vector(42) },
      limit,
      ...query,
    });
    assert.ok(hits.every(({ score }) => Number.isFinite(score)));
    return [effort.mock.calls[0]?.arguments[0] as number, hits.length];
  };
  const [part] = await read({});
  assert.ok(part !== undefined && part > 0 && part < 1, "no filter");
  assert.deepEqual(await read({ kinds: ["text"] }), [part, 10]);
  // Half of the rows, and one hundredth fewer.
  const groups = (n: number): FilterTerm[] => [
    { field: "group", op: "in", value: Array.from({ length: n }, (_, i) => String(i)) },
  ];
  assert.deepEqual(await read({ filter: groups(50) }), [part, 10]);
  assert.deepEqual(await read({ filter: groups(49) }), [1, 10]);
  // Fewer rows of the kind than asked for: each has its score.
  assert.deepEqual(await read({ kinds: ["audio"] }, 100), [1, 60]);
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
  const missed: Record<string, number> = {};
  for (let k = 0; k < 40; k++) {
    const near = (k * 7 + 3) % 50;
    // A key that is limited to a collection searches with the second of these.
    for (const [what, limit, term, matches] of [
      ["near", 10, { field: "near", op: "=", value: String(near) }, (n: number) => n % 50 === near],
      ["collection", 10, { field: "tree", op: "=", value: "small" }, (n: number) => n % 50 === 3],
      // Fewer matches than asked for: each still needs its score.
      ["few", 100, { field: "two", op: "=", value: String(k) }, (n: number) => n % 10007 === k],
    ] as const) {
      const hits = await store.query({
        vector: { space: SPACE, value: vector(k * 451) },
        limit,
        filter: [term],
      });
      const exact = expected(k * 451, limit, all.filter(matches));
      const keys = new Set(hits.filter((h) => Number.isFinite(h.score)).map((h) => h.row.key));
      missed[what] = (missed[what] ?? 0) + exact.filter((key) => !keys.has(key)).length;
    }
  }
  assert.deepEqual(missed, { near: 0, collection: 0, few: 0 });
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
  for (const n of [7, 4_321, 10_999])
    assert.deepEqual(
      (await nearest(n, 10)).map(({ key }) => key),
      expected(n, 10, all),
    );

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
