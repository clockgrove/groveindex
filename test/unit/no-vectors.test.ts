import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Index } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import type { Turn } from "../../src/lance-store/compact.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import type { Row } from "../../src/store.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const space = "words";
const value = Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
const row = (id: string, vector = true): Row => ({
  key: id,
  tree: "t",
  id,
  uri: "doc://" + id,
  path: id,
  sha256: id,
  view: "",
  viewKind: "text",
  text: "cobalt " + id,
  fields: { size: 1 },
  vectors: vector ? { [space]: value } : {},
});

async function fixture(t: TestContext, empty = false) {
  const dir = await tempDir("no-vectors");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, {
    embedders: [{ id: space, revision: "1", dimension: value.length }],
    fields: { size: "number" },
  });
  t.after(() => store.close());
  await store.upsert([row("gone"), row("one", !empty), row("two", !empty)]);
  await store.optimize();
  const name = store.documentsTable;
  const table = (await store["table"](name, "read"))!;
  const column = store.layout.spaces[0]!.column;
  await table.createIndex(column, {
    config: Index.ivfFlat({ numPartitions: 1, distanceType: "cosine" }),
  });
  await store.remove(["gone"]);
  await store.idle();
  const search = async () => {
    for (const q of [
      { text: "cobalt" },
      { filter: [{ field: "size", op: ">=" as const, value: 0 }] },
      { vector: { space, value } },
    ]) {
      const hits = await store.query({ ...q, limit: 10 });
      assert.deepEqual(
        hits.map((h) => h.row.id).sort(),
        empty && "vector" in q ? [] : ["one", "two"],
      );
    }
  };
  await search();
  // Use the worker's fallback so the spies observe the same LanceDB handle.
  const executable = process.execPath;
  process.execPath += ".missing";
  t.after(() => {
    process.execPath = executable;
  });
  const locked = () => {
    const held = tryLock(dir, "step");
    held?.release();
    return !held;
  };
  const create = t.mock.method(table, "createIndex");
  const touches: boolean[] = [];
  const update = table.update.bind(table);
  const writes = t.mock.method(table, "update", async (...args: Parameters<typeof update>) => {
    touches.push(locked());
    const [options] = args;
    assert.ok("valuesSql" in options);
    assert.deepEqual(options.valuesSql, { key: "key" });
    assert.equal(await table.countRows(`(${options.where}) AND ${column} IS NOT NULL`), 1);
    return update(...args);
  });
  const optimize = table.optimize.bind(table);
  const attempts: boolean[] = [];
  const fail = (times: number, save = false) =>
    t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
      attempts.push(locked());
      if (attempts.length <= times) {
        if (save && attempts.length > 1)
          await store.putSources([
            {
              tree: "extra",
              path: String(attempts.length),
              origin: "o",
              version: "2",
              sha256: "h",
              meta: "",
            },
          ]);
        throw new Error("Not found: /tmp/work/ivf_0.lance");
      }
      return optimize(options);
    });
  const refresh = async () => {
    const turn: Turn = { held: tryLock(dir, "upkeep"), did: [] };
    assert.ok(turn.held);
    try {
      return await store["refresh"](turn, name, table);
    } finally {
      turn.held?.release();
    }
  };
  return { store, table, create, writes, touches, attempts, fail, refresh, search };
}

test("locked pruning rewrites one live vector without replacing indexes", async (t) => {
  const { store, create, touches, attempts, fail, search } = await fixture(t);
  store["untidy"] = true;
  fail(1);
  await store.optimize();
  assert.deepEqual(attempts.slice(0, 2), [true, true]);
  assert.deepEqual(touches, [true]);
  assert.equal(create.mock.callCount(), 0);
  await search();
});

for (const step of ["pruning", "refresh"]) {
  test(step + " beside saves takes the lock only for the row write", async (t) => {
    const { store, create, touches, attempts, fail, refresh, search } = await fixture(t);
    fail(1);
    if (step === "refresh") await refresh();
    else {
      store["starting"] = store["untidy"] = true;
      await store.optimize();
    }
    assert.deepEqual(attempts.slice(0, 2), [false, false]);
    assert.deepEqual(touches, [true]);
    assert.equal(create.mock.callCount(), 0);
    await search();
  });
}

test("repeated vectorless saves defer first upkeep before the locked sweep", async (t) => {
  const { store, create, touches, attempts, fail, search } = await fixture(t);
  store["starting"] = store["untidy"] = true;
  fail(3, true);
  await store.optimize();
  assert.deepEqual(attempts, [false, false, false]);
  assert.deepEqual(touches, [true, true]);
  assert.equal(create.mock.callCount(), 0);
  await search();
  await store.optimize();
  assert.equal(attempts[3], false);
  await search();
});

test("an empty column ends refresh without a retry", async (t) => {
  const { create, touches, attempts, fail, refresh, search } = await fixture(t, true);
  fail(3);
  assert.equal(await refresh(), false);
  assert.deepEqual(attempts, [false]);
  assert.deepEqual(touches, []);
  assert.equal(create.mock.callCount(), 0);
  await search();
});

test("erasure replaces every index including the vector index", async (t) => {
  const { store, table, create, writes, search } = await fixture(t);
  writes.mock.restore();
  const columns = (await table.listIndices()).flatMap((i) => i.columns).sort();
  assert.ok(columns.includes(store.layout.spaces[0]!.column));
  assert.deepEqual(await store.erase({ now: true }), { complete: true });
  assert.deepEqual(
    create.mock.calls
      .map(({ arguments: [column, options] }) => {
        assert.equal(options?.replace, true);
        return column;
      })
      .sort(),
    columns,
  );
  await search();
});

test("an empty column permits optimization and erasure after removing the last vector", async (t) => {
  const { store, table, writes, search } = await fixture(t, true);
  writes.mock.restore();
  await store.optimize();
  await search();
  assert.deepEqual(await store.erase({ now: true }), { complete: true });
  const column = store.layout.spaces[0]!.column;
  assert.equal(
    (await table.listIndices()).some((i) => i.columns.includes(column)),
    false,
  );
  await search();
});

test("repeated merge failures leave a lost upkeep unfinished", async (t) => {
  const { store, attempts, fail, search } = await fixture(t);
  store["lostUpkeep"] = true;
  fail(3);
  await store["tend"](true);
  assert.deepEqual(attempts, [true, true, true]);
  assert.equal(store["lostUpkeep"], true);
  await search();
  await store.optimize();
  assert.equal(store["lostUpkeep"], false);
  await search();
});
