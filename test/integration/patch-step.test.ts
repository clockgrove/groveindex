import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Query } from "@lancedb/lancedb";
import { GroveIndexClient } from "../../src/client.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { Ledger } from "../../src/ledger.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function setup(t: TestContext, ids: string[]) {
  const dir = await tempDir("patch-step");
  const index = await LocalIndex.open({
    dir,
    fields: { shelf: "string", size: "number", tags: "strings" },
    embedder: new ScriptedEmbedder(),
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  let timing = "";
  const client = new GroveIndexClient({
    url: server.url,
    key: bearer,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      timing = response.headers.get("server-timing") ?? "";
      return response;
    },
  });
  await index.put(ids.map((id) => ({ id, markdown: "note " + id, fields: { shelf: id } })));
  return { client, dir, timing: () => timing };
}

// Count executions by projection. The patch scans complete rows with vectors,
// then the store reads the identities and vectors of the parts it replaces.
function countReads(t: TestContext) {
  const reads = { rows: 0, replaced: 0 };
  const projections = new WeakMap<Query, string[]>();
  const { select, [Symbol.asyncIterator]: iterate } = Query.prototype;
  t.after(() => Object.assign(Query.prototype, { select, [Symbol.asyncIterator]: iterate }));
  Query.prototype.select = function (columns) {
    if (Array.isArray(columns)) projections.set(this, columns);
    return select.call(this, columns);
  };
  Query.prototype[Symbol.asyncIterator] = function () {
    const columns = projections.get(this);
    if (columns?.includes("_searchText")) reads.rows++;
    else if (
      columns?.includes("viewKind") &&
      columns.includes("sha256") &&
      !columns.includes("key")
    )
      reads.replaced++;
    return iterate.call(this);
  };
  return reads;
}

test("a server patch reads once for all 64 documents and once for their replacements", async (t) => {
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  const { client } = await setup(t, ids);
  const reads = countReads(t);
  assert.equal((await client.patch(ids, { size: 3 })).patched, 64);
  assert.deepEqual(reads, { rows: 1, replaced: 1 });
  const { documents } = await client.list({ limit: 64 });
  assert.equal(documents.length, 64);
  for (const { id, fields } of documents) assert.deepEqual(fields, { shelf: id, size: 3 });
});

test("a server step keeps fields per document and the last value per field", async (t) => {
  const { client, dir } = await setup(t, ["a", "b"]);
  // Keep the background job runner from taking the earlier patches before the caller.
  const lock = tryLock(dir, "prepare");
  assert.ok(lock);
  // Released before the folder is deleted: Windows deletes no file that is held.
  try {
    const ledger = new Ledger(dir);
    try {
      const details = { origin: "push" };
      ledger.queue({
        job: "earlier",
        collection: "default",
        documents: [
          { id: "a", kind: "patch", fields: { size: 1, tags: ["a"] }, details },
          { id: "b", kind: "patch", fields: { shelf: "moved" }, details },
        ],
      });
    } finally {
      ledger.close();
    }
    const reads = countReads(t);
    assert.equal((await client.patch(["a", "b"], { size: 2 })).patched, 2);
    assert.deepEqual(reads, { rows: 1, replaced: 1 });
    assert.deepEqual((await client.get({ id: "a" }))?.fields, { shelf: "a", size: 2, tags: ["a"] });
    assert.deepEqual((await client.get({ id: "b" }))?.fields, { shelf: "moved", size: 2 });
  } finally {
    lock.release();
  }
});

test("Server-Timing reports patch reads", async (t) => {
  const { client, timing } = await setup(t, ["a"]);
  await client.patch("a", { size: 3 });
  assert.match(timing(), /\bpatch;dur=\d+\.\d\b/);
});

test("a patch cannot pass a waiting patch omitted from the step", async (t) => {
  const dir = await tempDir("patch-order");
  const ledger = new Ledger(dir);
  t.after(async () => {
    ledger.close();
    await cleanup(dir);
  });
  const queue = (job: string) =>
    ledger.queue({
      job,
      collection: "default",
      documents: [{ id: "a", kind: "patch", fields: { shelf: job } }],
    }).seqs[0]!;
  const first = queue("first");
  const last = queue("last");
  const together = { together: true };
  assert.deepEqual(ledger.take(64, { ...together, only: [last] }), []);
  assert.deepEqual(ledger.take(64, { ...together, skip: [first] }), []);
  assert.deepEqual(
    ledger.take(1, together).map((row) => row.seq),
    [first],
  );
  ledger.control("first", "pause");
  assert.deepEqual(ledger.take(64, together), []);
  ledger.control("first", "resume");
  assert.deepEqual(
    ledger.take(64, together).map((row) => row.seq),
    [first, last],
  );
});
