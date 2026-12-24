import assert from "node:assert/strict";
import { it } from "node:test";
import { INGEST_BATCH_SIZE, type IngestInput, IngestLedger } from "../src/ingest-ledger.ts";
import { LanceStore } from "../src/lance-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const options = {
  embedders: [{ id: "text", revision: "1", dimension: 2 }],
  fields: {},
  bucketTables: true,
};
const input: IngestInput = {
  job: "job's id",
  collection: "a",
  id: "doc's id",
  operation: "put",
  format: "1",
  embedder: "text@1",
  details: { span: [0, 10] },
};

it("folds only the latest enqueue for each document, even after a restart and replay", async (t) => {
  const dir = await tempDir("ledger");
  t.after(async () => {
    await cleanup(dir);
  });
  const first = await LanceStore.open(dir, options);
  const queue = new IngestLedger(first);
  const initial = await queue.enqueue([input, { ...input, collection: "b" }]);
  await queue.transition(
    initial.map((i) => i.sequence),
    () => ({ state: "embedded" }),
  );
  const later = await queue.enqueue([
    { ...input, job: "later" },
    { ...input, job: "later", operation: "remove" },
  ]);
  await queue.transition(
    later.map((i) => i.sequence),
    () => ({ state: "embedded" }),
  );
  first.close();
  const store = await LanceStore.open(dir, options);
  try {
    const ledger = new IngestLedger(store);
    assert.deepEqual(
      (await ledger.read(input.job)).map((i) => i.details),
      [input.details, input.details],
    );
    const applied: number[] = [];
    const fold = (seq: number[]) =>
      ledger.fold(seq, async (items) => {
        for (const item of items) {
          applied.push(item.sequence);
          await store.recordBuiltFrom(item.collection, { head: item.operation, at: "now" });
        }
      });
    await fold([3, 4, 4]);
    await fold([1, 2]);
    await fold([1, 2, 3, 4]);
    assert.deepEqual(applied, [4, 2]);
    assert.equal((await store.builtFrom("a"))?.head, "remove");
    assert.equal((await store.builtFrom("b"))?.head, "put");
    assert.deepEqual(
      (await ledger.read()).map((i) => i.state),
      ["superseded", "committed", "superseded", "committed"],
    );
    assert.deepEqual(await ledger.transition([1, 2, 3, 4], () => ({ state: "queued" })), []);
  } finally {
    store.close();
  }
});

it("serializes sequence allocation across local handles and bounds a write", async () => {
  const dir = await tempDir("ledger");
  const a = await LanceStore.open(dir, options);
  const b = await LanceStore.open(dir, options);
  try {
    const ledger = new IngestLedger(a);
    await Promise.all([ledger.enqueue([input]), new IngestLedger(b).enqueue([input])]);
    await assert.rejects(ledger.enqueue(Array(INGEST_BATCH_SIZE + 1).fill(input)), RangeError);
    assert.deepEqual(
      (await ledger.read()).map((i) => i.sequence),
      [1, 2],
    );
    const batch = await ledger.enqueue(
      Array.from({ length: INGEST_BATCH_SIZE }, (_, i) => ({ ...input, id: String(i) })),
    );
    const ids = batch.map((item) => item.sequence);
    await ledger.transition(ids, () => ({ state: "embedded" }));
    await ledger.fold(ids, async (items) => {
      assert.equal(items.length, INGEST_BATCH_SIZE);
    });
    assert.equal(
      (await ledger.read(ids)).filter((item) => item.state === "committed").length,
      INGEST_BATCH_SIZE,
    );
  } finally {
    a.close();
    b.close();
    await cleanup(dir);
  }
});

it("rejects ingest identifiers that cannot round-trip through UTF-8", async () => {
  const dir = await tempDir("ledger");
  const store = await LanceStore.open(dir, options);
  try {
    const ledger = new IngestLedger(store);
    const valid = { ...input, id: "\uFFFD", job: "\uFFFD" };
    for (const key of ["id", "collection", "job"]) {
      await assert.rejects(ledger.enqueue([valid, { ...input, [key]: "\uD800" }]), RangeError);
    }
    await ledger.enqueue([valid, { ...input, id: "📄" }]);
    await assert.rejects(ledger.read("\uD800"), RangeError);
    assert.deepEqual(
      (await ledger.read()).map((item) => item.id),
      ["\uFFFD", "📄"],
    );
  } finally {
    store.close();
    await cleanup(dir);
  }
});

it("snapshots ingest batches before waiting for the writer", async () => {
  const dir = await tempDir("ledger");
  const store = await LanceStore.open(dir, options);
  try {
    const ledger = new IngestLedger(store);
    const doc = { ...input, details: { span: [0, 10] } };
    const batch = [doc];
    const enqueue = ledger.enqueue(batch);
    batch.push(...Array(INGEST_BATCH_SIZE).fill(input));
    doc.id = "changed";
    doc.details.span[1] = 20;
    await enqueue;
    assert.deepEqual(
      (await ledger.read()).map(({ id, details }) => ({ id, details })),
      [{ id: input.id, details: input.details }],
    );
    await ledger.enqueue([{ ...input, id: "second" }]);
    const selection = [1];
    const transition = ledger.transition(selection, () => ({ state: "embedded" }));
    selection.push(2);
    assert.deepEqual(
      (await transition).map((item) => item.sequence),
      [1],
    );
    await ledger.transition([2], () => ({ state: "embedded" }));
    const fold = ledger.fold(selection, async (items) => {
      assert.deepEqual(
        items.map((item) => item.sequence),
        [1, 2],
      );
    });
    selection.pop();
    assert.deepEqual(
      (await fold).map((item) => item.sequence),
      [1, 2],
    );
  } finally {
    store.close();
    await cleanup(dir);
  }
});
