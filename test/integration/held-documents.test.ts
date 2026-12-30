import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Query } from "@lancedb/lancedb";
import { GroveIndexClient } from "../../src/client.ts";
import { createKey } from "../../src/keys.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import type { FilterTerm } from "../../src/store.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { pausedJob } from "../helpers/jobs.ts";

const note = (id: string, shelf?: string) => ({
  id,
  markdown: `note ${id}`,
  ...(shelf && { fields: { shelf } }),
});
const inA: FilterTerm[] = [{ field: "shelf", op: "=", value: "a" }];

async function open(t: TestContext) {
  const dir = await tempDir("held-documents");
  const index = await LocalIndex.open({
    dir,
    fields: { shelf: "string" },
    embedder: new ScriptedEmbedder(),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return index;
}

/** Documents that are indexed, that wait, both, and neither. */
async function filled(t: TestContext) {
  const index = await open(t);
  await index.put([note("in-a", "a"), note("in-b", "b"), note("both", "a"), note("gone", "a")]);
  await index.remove("gone");
  const waiting = [note("new-a", "a"), note("new-b", "b"), note("new"), note("both", "a")];
  await pausedJob(await index.jobs(), waiting);
  const ids = ["new-b", "both", "unknown", "in-b", "new", "gone", "in-a", "new-a", "both"];
  return { index, ids };
}

it("says which documents are indexed and which wait, in the order asked", async (t) => {
  const { index, ids } = await filled(t);
  assert.deepEqual(await index.heldDocuments({ ids }), {
    ids: ["both", "in-b", "in-a"],
    queued: ["new-b", "new", "new-a"],
  });
  const ofA = { ids: ["both", "in-a"], queued: ["new-a"] };
  assert.deepEqual(await index.heldDocuments({ ids, filter: inA }), ofA);
  assert.deepEqual(await index.heldDocuments({ ids, where: "shelf=a" }), ofA);
  assert.deepEqual(await index.heldDocuments({ ids: [] }), { ids: [], queued: [] });
  await assert.rejects(index.heldDocuments({ ids, where: "other=a" }), { code: "invalid_input" });
});

it("asks a server in several requests for more ids than it takes at once", async (t) => {
  const { index, ids } = await filled(t);
  const server = await startServer({ indexes: [index], keys });
  t.after(() => server.close());
  const sent: number[] = [];
  const client = new GroveIndexClient({
    url: server.url,
    key: bearer,
    fetch: (input, init) => {
      sent.push((JSON.parse(init!.body as string) as { ids: string[] }).ids.length);
      return fetch(input, init);
    },
  });
  const others = Array.from({ length: 10_000 }, (_, i) => `other-${i}`);
  const many = ["in-b", "new", ...others, ...ids];
  assert.deepEqual(await client.heldDocuments({ ids: many, deadlineMs: 60_000 }), {
    ids: ["in-b", "both", "in-a"],
    queued: ["new", "new-b", "new-a"],
  });
  assert.deepEqual(sent, [10_000, 8]);
});

it("tells a limited key of no document outside its filter or collection", async (t) => {
  const { index, ids } = await filled(t);
  const some = createKey({ scope: "read", label: "some", baseFilter: inA });
  const elsewhere = createKey({ scope: "write", label: "elsewhere", collections: ["other"] });
  const server = await startServer({
    indexes: [index],
    keys: [...keys, some.entry, elsewhere.entry],
  });
  t.after(() => server.close());
  const as = (key: string) => new GroveIndexClient({ url: server.url, key });
  assert.deepEqual(await as(bearer).heldDocuments({ ids }), await index.heldDocuments({ ids }));
  assert.deepEqual(await as(some.secret).heldDocuments({ ids }), {
    ids: ["both", "in-a"],
    queued: ["new-a"],
  });
  await assert.rejects(as(elsewhere.secret).heldDocuments({ ids }), { code: "forbidden" });
});

it("counts a save that searches do not show yet as waiting", async (t) => {
  const index = await open(t);
  await index.put(note("shown"));
  // As where a save waits for the folder's copy: searches stay at the version that has.
  // biome-ignore lint/suspicious/noExplicitAny: the version is private.
  const store = index.lanceStore as any;
  const version = await (await store.table(store.layout.rowsName, "read")).version();
  await index.put(note("later"));
  store.lookedAt = Number.POSITIVE_INFINITY;
  store.pins = new Map([[store.layout.rowsName, version]]);
  assert.deepEqual(await index.heldDocuments({ ids: ["later", "shown", "unknown"] }), {
    ids: ["shown"],
    queued: ["later"],
  });
});

it("reads the documents it is asked for, not the collection", async (t) => {
  const index = await open(t);
  await index.put(Array.from({ length: 400 }, (_, i) => note(`n${i}`, i % 2 ? "a" : "b")));
  await index.lanceStore!.optimize();
  const plans: Promise<string>[] = [];
  const { toArray, [Symbol.asyncIterator]: iterate } = Query.prototype;
  t.after(() => Object.assign(Query.prototype, { toArray, [Symbol.asyncIterator]: iterate }));
  Query.prototype.toArray = function (options) {
    plans.push(this.analyzePlan());
    return toArray.call(this, options);
  };
  Query.prototype[Symbol.asyncIterator] = function () {
    plans.push(this.analyzePlan());
    return iterate.call(this);
  };
  const ids = ["n1", "n2", "n3"];
  assert.deepEqual((await index.heldDocuments({ ids })).ids, ids);
  assert.deepEqual((await index.heldDocuments({ ids, filter: inA })).ids, ["n1", "n3"]);
  assert.deepEqual((await index.heldDocuments({ ids, where: "shelf=a" })).ids, ["n1", "n3"]);
  assert.ok(plans.length >= 3);
  // Each document has two rows.
  for (const plan of await Promise.all(plans)) {
    assert.match(plan, /ScalarIndexQuery.*\[(key|id) = /);
    for (const [, rows] of plan.matchAll(/output_rows=(\d+)/g)) assert.ok(Number(rows) <= 6, plan);
  }
});
