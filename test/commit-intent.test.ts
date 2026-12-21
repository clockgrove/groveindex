import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import { connect, type Connection } from "@lancedb/lancedb";
import { CommitJournal, type CommitStep } from "../src/commit-intent.ts";
import { S3Lease, s3Root } from "../src/lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

const steps: CommitStep[] = ["rows", "sources"].map((table) => ({
  table,
  kind: "merge",
  payload: { id: "fresh" },
}));

async function setup(t: TestContext) {
  const { bucket, endpoint, region, credentials, puts, collide } = await startConditionalS3(t);
  const options = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/index`;
  const { client, target } = s3Root(uri, options);
  t.after(() => client.destroy());
  async function open() {
    const db = await connect(uri, { readConsistencyInterval: 0, storageOptions: options });
    t.after(() => db.close());
    return db;
  }
  const reader = await open();
  const rows = await reader.createTable("rows", [{ id: "seed" }]);
  const sources = await reader.createTable("sources", [{ id: "seed" }]);
  t.after(() => {
    rows.close();
    sources.close();
  });
  function journal(db: Connection, lease: S3Lease, apply: (step: CommitStep) => Promise<void>) {
    const writer = new CommitJournal(uri, options, lease, db, apply);
    t.after(() => writer.destroy());
    return writer;
  }
  async function read(key = "_groveindex/checkpoint.json") {
    const { Body } = await client.send(new GetObjectCommand(target(key)));
    return JSON.parse(await Body!.transformToString());
  }
  return {
    rows,
    sources,
    puts,
    collide,
    unblock: (Key: string) =>
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key,
          IfMatch: '"missing"',
          Body: "probe",
        }),
      ),
    journal,
    open,
    read,
    lease: (ms?: number, step?: number) => new S3Lease(uri, options, ms, step),
    steal: () =>
      client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch: 2, expiresAt: Date.now() + 60_000 }),
        }),
      ),
  };
}

async function merge(db: Connection, step: CommitStep) {
  assert.equal(step.kind, "merge");
  const table = await db.openTable(step.table);
  try {
    await table
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([step.payload as { id: string }]);
  } finally {
    table.close();
  }
}

test("takeover finishes a half-applied intent and restores late Lance commits", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const first = await f.open();
  const lease = f.lease(4_000, 2_000);
  const writer = f.journal(first, lease, async (step) => {
    if (step.table === "sources") throw new Error("interrupted");
    await merge(first, step);
  });
  await assert.rejects(writer.commit(steps), /interrupted/);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [2, 1]);
  const { pending, versions } = await f.read();
  assert.deepEqual(pending, {
    epoch: 1,
    tables: ["rows", "sources"],
    steps,
    batchId: pending.batchId,
    next: 1,
  });
  assert.equal(versions.rows.epoch, 1);
  assert.equal(versions.rows.batchId, pending.batchId);
  assert.equal(versions.rows.version, 2);
  const stored = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, stored.expiresAt - Date.now() + 1));
  const second = await f.open();
  const successor = f.lease();
  const replayed: string[] = [];
  const recovering = f.journal(second, successor, async (step) => {
    replayed.push(step.table);
    await merge(second, step);
  });
  await recovering.recover();
  assert.deepEqual(replayed, ["sources"]);
  const done = await f.read();
  assert.equal(done.pending, undefined);
  assert.equal(done.epoch, 2);
  assert.deepEqual(done.versions.rows, versions.rows);
  const metadata = done.versions.sources.metadata;
  assert.deepEqual(await f.read(metadata), {
    table: "sources",
    epoch: 2,
    batchId: pending.batchId,
    version: 2,
    metadata,
  });
  await successor.release();
  await f.rows.add([{ id: "late" }]);
  const third = await f.open();
  await f.journal(third, f.lease(), async () => assert.fail("no replay due")).recover();
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [4, 2]);
  for (const table of [f.rows, f.sources]) {
    assert.deepEqual((await table.query().toArray()).map((row) => row.id).sort(), [
      "fresh",
      "seed",
    ]);
  }
  const repaired = await f.read();
  assert.equal(repaired.versions.rows.epoch, 3);
  assert.equal(repaired.versions.rows.version, 4);
  assert.deepEqual(repaired.versions.sources, done.versions.sources);
  const writes = f.puts.filter((p) => p.key.endsWith("checkpoint.json"));
  assert.equal(writes[0]!.ifNoneMatch, "*");
  assert.ok(writes.slice(1).every((p) => p.ifMatch && p.status === 200));
});

test("failed conditional renewal drops the lease before either Lance table changes", {
  timeout: 15_000,
}, async (t) => {
  const f = await setup(t);
  const lease = f.lease(3_000, 2_500);
  const writer = f.journal(await f.open(), lease, async () => assert.fail("unexpected mutation"));
  assert.equal(await lease.acquire(), 1);
  await sleep(1_001);
  await f.steal();
  await assert.rejects(writer.commit(steps), { code: "store_locked" });
  assert.equal(lease.remainingMs(1), 0);
  assert.equal(f.puts.filter((p) => p.key.endsWith("lease.json")).at(-1)?.status, 412);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [1, 1]);
  await f.rows.add([{ id: "external" }]);
  assert.equal(await f.rows.version(), 2);
});

test("a timed-out manifest lands once and the next epoch restores and replays it", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const first = await f.open();
  const lease = f.lease(4_000, 2_000);
  let manifest: string | undefined;
  f.collide((key) => {
    if (!key.endsWith(".manifest")) return false;
    manifest = key;
    return true;
  });
  const landed = Promise.withResolvers<void>();
  const writer = f.journal(first, lease, async (step) => {
    await merge(first, step).then(landed.resolve, landed.reject);
    await landed.promise;
  });
  await assert.rejects(writer.commit(steps), /deadline exceeded/);
  assert.equal(lease.remainingMs(1), 0);
  assert.ok(manifest);
  // A deliberately mismatched precondition frees the real PUT without writing a competing manifest.
  await assert.rejects(
    f.unblock(manifest),
    (error: unknown) =>
      error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412,
  );
  await landed.promise;
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [2, 1]);
  assert.equal((await f.read()).pending.next, 0);
  const stored = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, stored.expiresAt - Date.now() + 1));
  const second = await f.open();
  const successor = f.journal(second, f.lease(), async (step) => {
    if (step.kind === "create" && (await second.tableNames()).includes(step.table)) return;
    await merge(second, step);
  });
  await successor.recover();
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [4, 2]);
  const state = await f.read();
  assert.equal(state.pending, undefined);
  assert.equal(state.versions.rows.epoch, 2);
  await successor.commit([{ table: "rows", kind: "create", payload: null }]);
  assert.deepEqual((await f.read()).versions, state.versions);
});
