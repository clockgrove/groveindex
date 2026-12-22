import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { connect } from "@lancedb/lancedb";
import { builtTableName, LanceStore, rowsTableName } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import type { Fields, Row } from "../src/store.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function setup(t: TestContext, initial: Fields = {}) {
  const { bucket, endpoint, region, credentials, puts } = await startConditionalS3(t);
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/index`;
  const { client, target } = s3Root(uri, storageOptions);
  t.after(() => client.destroy());
  const embedders = [{ id: "local", revision: "1", dimension: 3 }];
  const name = builtTableName(embedders, initial);
  async function open(fields = initial) {
    const store = await LanceStore.open(uri, {
      remote: true,
      storageOptions,
      embedders,
      fields,
    });
    t.after(() => store.close());
    return store;
  }
  const writer = await open();
  await writer.batch(async () => {
    await writer.recordBuiltFrom("tree", { head: "original", at: "then" });
    await writer.recordEmbedders(embedders);
  });
  const db = await connect(uri, { readConsistencyInterval: 0, storageOptions });
  const built = await db.openTable(name);
  const ledger = await db.openTable("embedders");
  t.after(() => {
    built.close();
    ledger.close();
    db.close();
  });
  return {
    open,
    db,
    writer,
    name,
    embedders,
    puts,
    versions: () => Promise.all([built.version(), ledger.version()]),
    checkpoint: async () => {
      const { Body } = await client.send(
        new GetObjectCommand(target("_groveindex/checkpoint.json")),
      );
      return JSON.parse(await Body!.transformToString());
    },
    invalidate: (epoch: number) =>
      client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch, expiresAt: 0 }),
        }),
      ),
  };
}

test("a failed remote renewal leaves both versions intact and reads still refresh", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.versions();
  assert.equal((await f.writer.builtFrom("tree"))?.head, "original");
  await f.invalidate(2);
  await assert.rejects(f.writer.reset({ keepVectors: true }), { code: "store_locked" });
  assert.equal(f.puts.filter((p) => p.key.endsWith("lease.json")).at(-1)?.status, 412);
  assert.deepEqual(await f.versions(), before);
  assert.equal((await f.checkpoint()).pending.next, 0);
  const next = await f.open();
  await next.recordBuiltFrom("tree", { head: "fresh", at: "now" });
  assert.equal((await f.writer.builtFrom("tree"))?.head, "fresh");
  assert.deepEqual(await next.embedders(), f.embedders);
});

test("a writer that loses the lease after saving a batch does not say it did nothing", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const slot = await f.writer.writerSlot();
  await f.writer.recordBuiltFrom("tree", { head: "saved", at: "now" });
  await f.invalidate(9);
  const second = f.writer.reset({ keepVectors: true });
  await assert.rejects(second, { code: "unavailable", hint: /Part of the write may be saved/ });
  await slot.release();
  // The next writer's turn starts with nothing saved, so a refusal is safe to send again.
  const next = await f.writer.writerSlot();
  await f.invalidate(10);
  await f.writer.recordBuiltFrom("tree", { head: "again", at: "now" });
  await next.release();
  const third = await f.writer.writerSlot();
  await f.invalidate(11);
  await assert.rejects(f.writer.reset({ keepVectors: true }), { code: "store_locked" });
  await third.release();
});

test("a new remote writer completes the interrupted reset before staging more work", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.versions();
  await f.writer.releaseLease();
  const next = await f.open();
  // A fresh holder's first step needs no renewal. Change the ETag before the second.
  await assert.rejects(
    next.batch(async () => {
      await next.reset({ keepVectors: true });
      await f.invalidate(3);
    }),
    { code: "unavailable" },
  );
  const partial = await f.checkpoint();
  assert.deepEqual(partial.pending.tables, [f.name, "embedders"]);
  assert.equal(partial.pending.next, 1);
  assert.deepEqual(await f.versions(), [before[0] + 1, before[1]]);
  const successor = await f.open();
  await successor.batch(async () => {
    assert.equal(await successor.builtFrom("tree"), undefined);
    assert.deepEqual(await successor.embedders(), []);
  });
  const repaired = await f.checkpoint();
  assert.equal(repaired.pending, undefined);
  assert.equal(repaired.versions[f.name].epoch, 2);
  assert.equal(repaired.versions.embedders.epoch, 4);
  assert.equal(repaired.versions[f.name].batchId, repaired.versions.embedders.batchId);
  assert.deepEqual(
    await f.versions(),
    before.map((v) => v + 1),
  );
  await successor.releaseLease();
  await f.writer.recordEmbedders(f.embedders);
  assert.deepEqual(await successor.embedders(), f.embedders);
});

test("a remote batch cannot reacquire an expired lease to publish staged work", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.checkpoint();
  const versions = await f.versions();
  await assert.rejects(
    f.writer.batch(async () => {
      await f.writer.reset({ keepVectors: true });
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    }),
    { code: "store_locked" },
  );
  t.mock.timers.reset();
  assert.deepEqual(await f.checkpoint(), before);
  assert.deepEqual(await f.versions(), versions);
});

function row(path: string): Row {
  return {
    tree: "tree",
    path,
    id: path,
    key: path,
    uri: path,
    sha256: path,
    view: "",
    viewKind: "text",
    text: "content",
    fields: {},
    vectors: {},
  };
}

test("remote writes and deletes accept reordered field declarations", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t, { label: "string", rank: "number" });
  await f.writer.upsert([{ ...row("old"), fields: { label: "before", rank: 1 } }]);
  await f.writer.releaseLease();
  const next = await f.open({ rank: "number", label: "string" });
  const fields = { rank: 2, label: "after" };
  await next.batch(async () => {
    await next.removePaths("tree", ["old"]);
    await next.upsert([{ ...row("new"), fields }]);
  });
  assert.deepEqual(
    (await next.query({ limit: 2 })).map(({ row }) => [row.path, row.fields]),
    [["new", fields]],
  );
});

test("remote optimize covers later rows in full-text and scalar indexes", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t);
  for (const path of ["first", "second"]) {
    await f.writer.upsert([row(path)]);
    await f.writer.optimize();
  }
  const table = await f.db.openTable(rowsTableName(f.embedders, {}));
  t.after(() => table.close());
  const indexes = await table.listIndices();
  for (const column of ["_searchText", "tree", "key", "id", "uri", "path", "sha256"]) {
    const index = indexes.find((i) => i.columns.includes(column));
    assert.ok(index, column);
    const stats = await table.indexStats(index.name);
    assert.equal(stats?.numIndexedRows, 2, column);
    assert.equal(stats?.numUnindexedRows, 0, column);
  }
});

test("a remote reset renews while staging pages across a lease duration", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t);
  await f.writer.upsert(Array.from({ length: 1024 }, (_, i) => row(String(i))));
  const remove = f.writer.removePaths.bind(f.writer);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.method(f.writer, "removePaths", async (tree: string, paths: string[]) => {
    t.mock.timers.tick(17_000);
    await remove(tree, paths);
  });
  await f.writer.resetOrigin("tree", "owner", { keepVectors: true });
  assert.deepEqual(await f.writer.query({ limit: 1 }), []);
  assert.equal(await f.writer.builtFrom("tree"), undefined);
  assert.equal((await f.checkpoint()).epoch, 1);
});

test("takeover replays a single document larger than the checkpoint", {
  timeout: 90_000,
}, async (t) => {
  const f = await setup(t);
  await f.writer.releaseLease();
  const next = await f.open();
  const value = "\\".repeat(17 * 1024 * 1024);
  await assert.rejects(
    next.batch(async () => {
      await next.upsert([{ ...row("large"), metadata: { value } }]);
      await f.invalidate(3);
    }),
    { code: "unavailable" },
  );
  const partial = await f.checkpoint();
  assert.equal(partial.pending.next, 1);
  assert.equal(partial.pending.steps[1].chunks.length, 5);
  const successor = await f.open();
  await successor.batch(async () => {
    const hits = await successor.query({ limit: 2 });
    assert.equal(hits.length, 1);
    assert.ok(hits[0]?.row.metadata?.value === value);
  });
  assert.equal((await f.checkpoint()).pending, undefined);
});
