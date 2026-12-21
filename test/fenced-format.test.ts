import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { connect } from "@lancedb/lancedb";
import { FORMAT_TABLE, initializeFormat } from "../src/index-format.ts";
import { builtTableName, LanceStore } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function fixture(t: TestContext) {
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
  const db = await connect(uri, { readConsistencyInterval: 0, storageOptions });
  t.after(() => {
    client.destroy();
    db.close();
  });
  const embedders = [{ id: "local", revision: "1", dimension: 3 }];
  async function open() {
    const store = await LanceStore.open(uri, {
      remote: true,
      storageOptions,
      embedders,
      fields: {},
    });
    t.after(() => store.close());
    return store;
  }
  async function table(name: string) {
    const handle = await db.openTable(name);
    t.after(() => handle.close());
    return handle;
  }
  return {
    db,
    open,
    table,
    puts,
    built: builtTableName(embedders, {}),
    read: async (key = "_groveindex/checkpoint.json") => {
      const { Body } = await client.send(new GetObjectCommand(target(key)));
      return JSON.parse(await Body!.transformToString());
    },
    invalidate: () =>
      client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch: 2, expiresAt: 0 }),
        }),
      ),
  };
}

const build = { head: "original", at: "then" };

test("failed renewal leaves the writer record and build untouched during resetTree", {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const writer = await f.open();
  await writer.recordBuiltFrom("tree", build);
  const format = await f.table(FORMAT_TABLE);
  await format.update({ values: { groveIndexVersion: "earlier" } });
  const before = await format.version();
  await f.invalidate();
  await assert.rejects(writer.resetTree("tree", { keepVectors: true }), { code: "store_locked" });
  assert.equal(await format.version(), before);
  assert.equal((await writer.format())?.groveIndexVersion, "earlier");
  assert.deepEqual(await writer.builtFrom("tree"), build);
});

test("renewal separates populated format creation from the first data table and takeover completes the batch", {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const writer = await f.open();
  await assert.rejects(
    writer.batch(async () => {
      await writer.recordBuiltFrom("tree", build);
      await f.invalidate();
    }),
    { code: "store_locked" },
  );
  assert.equal(f.puts.filter((p) => p.key.endsWith("lease.json")).at(-1)?.status, 412);
  assert.deepEqual(await f.db.tableNames(), [FORMAT_TABLE]);
  const partial = await f.read();
  assert.deepEqual(partial.pending.tables, [FORMAT_TABLE, f.built]);
  assert.equal(partial.pending.next, 1);
  const entry = partial.versions[FORMAT_TABLE];
  assert.equal(entry.version, 1);
  assert.equal(entry.epoch, 1);
  assert.equal(entry.batchId, partial.pending.batchId);
  assert.deepEqual(await f.read(entry.metadata), { table: FORMAT_TABLE, ...entry });
  const next = await f.open();
  await next.batch(async () => {
    assert.deepEqual(await next.builtFrom("tree"), build);
  });
  const repaired = await f.read();
  assert.equal(repaired.pending, undefined);
  assert.deepEqual(repaired.versions[FORMAT_TABLE], entry);
  assert.equal(repaired.versions[f.built].epoch, 3);
  assert.equal(repaired.versions[f.built].batchId, entry.batchId);
  assert.equal(await (await f.table(FORMAT_TABLE)).countRows(), 1);
});

test("writer refresh shares its build intent and records the committed format version", {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const expected = await initializeFormat(f.db);
  const format = await f.table(FORMAT_TABLE);
  await format.update({ values: { groveIndexVersion: "earlier", lanceVersion: "earlier" } });
  const before = await format.version();
  const writer = await f.open();
  await writer.batch(async () => {
    await writer.recordBuiltFrom("tree", build);
    assert.equal(await format.version(), before);
  });
  const { versions } = await f.read();
  const entry = versions[FORMAT_TABLE];
  assert.ok(entry);
  assert.equal(entry.batchId, versions[f.built].batchId);
  assert.equal(entry.epoch, 1);
  assert.equal(entry.version, before + 1);
  assert.equal(await format.version(), entry.version);
  assert.deepEqual(await f.read(entry.metadata), { table: FORMAT_TABLE, ...entry });
  assert.deepEqual(await writer.format(), expected);
});

test("unsupported format stops takeover before restoring a newer build version", {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const writer = await f.open();
  await writer.recordBuiltFrom("tree", build);
  await writer.releaseLease();
  const format = await f.table(FORMAT_TABLE);
  const built = await f.table(f.built);
  await format.update({ values: { formatVersion: 2 } });
  await built.delete("true");
  const before = await built.version();
  const next = await f.open();
  await assert.rejects(next.optimize(), { code: "index_format_unsupported" });
  assert.equal(await built.version(), before);
  assert.equal(await built.countRows(), 0);
  assert.equal(await format.version(), 2);
});
