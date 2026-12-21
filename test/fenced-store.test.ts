import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { connect } from "@lancedb/lancedb";
import { builtTableName, LanceStore } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function setup(t: TestContext) {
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
  const name = builtTableName(embedders, {});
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
    { code: "store_locked" },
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
