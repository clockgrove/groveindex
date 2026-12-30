import assert from "node:assert/strict";
import { test } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import type { Row } from "../../src/store.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("of rows that score the same, a ranking holds the first by key, however many there are", async (t) => {
  const dir = await tempDir("tied-rows");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [], fields: {} });
  t.after(() => store.close());
  const row = (n: number, text: string): Row => {
    const id = String(n).padStart(5, "0");
    const names = { key: `t:${id}#main`, tree: "t", path: id, id, uri: `doc://${id}`, sha256: id };
    return { ...names, view: "main", viewKind: "text", text, fields: {}, vectors: {} };
  };
  // More than are read at once, the last keys first, and the last batch not yet in the text index.
  const ids = Array.from({ length: 12_000 }, (_, i) => 12_000 - i);
  await store.upsert(ids.slice(0, 11_700).map((n) => row(n, "a red lantern")));
  await store.optimize();
  await store.upsert(ids.slice(11_700).map((n) => row(n, "a red lantern")));
  await store.upsert([row(20_000, "lantern lantern lantern")]);
  const first = async (limit: number) =>
    (await store.query({ text: "lantern", limit, names: true })).map((h) => Number(h.row.id));
  for (const limit of [100, 400])
    assert.deepEqual(await first(limit), [20_000, ...ids.toReversed().slice(0, limit - 1)]);
});
