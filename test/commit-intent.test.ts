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
  const s3 = await startConditionalS3(t);
  const { bucket, endpoint, region, credentials, puts, collide } = s3;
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
  function journal(
    db: Connection,
    lease: S3Lease,
    apply: ConstructorParameters<typeof CommitJournal>[4],
  ) {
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
    refuse: s3.refuse,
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
    lease: (ms?: number, step?: number, upkeep?: number) =>
      new S3Lease(uri, options, ms, step, upkeep),
    steal: (expiresAt = Date.now() + 60_000) =>
      client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch: 2, expiresAt }),
        }),
      ),
  };
}

async function merge(db: Connection, step: CommitStep, guard: () => void) {
  assert.equal(step.kind, "merge");
  const table = await db.openTable(step.table);
  try {
    guard();
    await table
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([step.payload as { id: string }]);
    return true;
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
  const writer = f.journal(first, lease, async (step, guard) => {
    if (step.table === "sources") throw new Error("interrupted");
    return merge(first, step, guard);
  });
  await assert.rejects(writer.commit(steps), /interrupted/);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [2, 1]);
  const { pending, versions } = await f.read();
  assert.deepEqual(pending, {
    epoch: 1,
    tables: ["rows", "sources"],
    steps,
    batchId: pending.batchId,
    next: 0,
  });
  assert.equal(versions.rows.version, 1);
  const stored = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, stored.expiresAt - Date.now() + 1));
  const second = await f.open();
  const successor = f.lease();
  const replayed: string[] = [];
  const recovering = f.journal(second, successor, async (step, guard) => {
    replayed.push(step.table);
    return merge(second, step, guard);
  });
  await recovering.recover();
  assert.deepEqual(replayed, ["rows", "sources"]);
  const done = await f.read();
  assert.equal(done.pending, undefined);
  assert.equal(done.epoch, 2);
  // The half-applied table went back first, so its step is not applied twice.
  const { batchId } = pending;
  assert.deepEqual(done.versions, {
    rows: { version: 4, epoch: 2, batchId },
    sources: { version: 2, epoch: 2, batchId },
  });
  await successor.release();
  await f.rows.add([{ id: "late" }]);
  const third = await f.open();
  await f.journal(third, f.lease(), async () => assert.fail("no replay due")).recover();
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [6, 2]);
  for (const table of [f.rows, f.sources]) {
    assert.deepEqual((await table.query().toArray()).map((row) => row.id).sort(), [
      "fresh",
      "seed",
    ]);
  }
  const repaired = await f.read();
  assert.equal(repaired.versions.rows.epoch, 3);
  assert.equal(repaired.versions.rows.version, 6);
  assert.deepEqual(repaired.versions.sources, done.versions.sources);
  const writes = f.puts.filter((p) => p.key.endsWith("checkpoint.json"));
  assert.equal(writes[0]!.ifNoneMatch, "*");
  assert.ok(writes.slice(1).every((p) => p.ifMatch && p.status === 200));
});

test("saves the record at once, and again after a wait when the store refuses it for its pace", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const writer = f.journal(db, f.lease(), async (step, guard) => merge(db, step, guard));
  await writer.commit(steps);
  let began = Date.now();
  for (let i = 0; i < 3; i++) await writer.commit(steps, "held");
  assert.ok(Date.now() - began < 3_000, "six saves do not wait a second each");
  f.refuse("checkpoint.json", 2);
  began = Date.now();
  await writer.commit(steps, "held");
  assert.ok(Date.now() - began >= 3_000);
  assert.equal((await f.read()).pending, undefined);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [6, 6]);
  // A refused save that landed all the same is known for its own.
  f.refuse("checkpoint.json", 1, true);
  await writer.commit(steps, "held");
  assert.equal((await f.read()).pending, undefined);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [7, 7]);
  f.refuse("checkpoint.json", 9);
  await assert.rejects(writer.commit(steps, "held"), { code: "unavailable" });
  // The intent never landed, so nothing was written.
  assert.equal((await f.read()).pending, undefined);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [7, 7]);
});

test("a closing save refused for good leaves a write the next writer finishes once", {
  timeout: 45_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const lease = f.lease(4_000, 2_000);
  const writer = f.journal(db, lease, async (step, guard) => {
    if (step.table === "sources") f.refuse("checkpoint.json", 4);
    return merge(db, step, guard);
  });
  // The waits are longer than the lease, which is renewed before each try.
  await assert.rejects(writer.commit(steps), { code: "unavailable" });
  assert.ok((await f.read()).pending);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [2, 2]);
  const { expiresAt } = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, expiresAt - Date.now() + 1));
  const next = await f.open();
  await f
    .journal(next, f.lease(), async (step, guard) => merge(next, step, guard))
    .commit([{ ...steps[0]!, payload: { id: "later" } }]);
  assert.equal((await f.read()).pending, undefined);
  for (const [table, ids] of [
    [f.rows, ["fresh", "later", "seed"]],
    [f.sources, ["fresh", "seed"]],
  ] as const)
    assert.deepEqual((await table.query().toArray()).map((row) => row.id).sort(), ids);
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
  const writer = f.journal(first, lease, async (step, guard) => {
    await merge(first, step, guard).then(() => landed.resolve(), landed.reject);
    await landed.promise;
    return true;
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
  const successor = f.journal(second, f.lease(), async (step, guard) => {
    if (step.kind === "create" && (await second.tableNames()).includes(step.table)) return false;
    return merge(second, step, guard);
  });
  await successor.recover();
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [4, 2]);
  const state = await f.read();
  assert.equal(state.pending, undefined);
  assert.equal(state.versions.rows.epoch, 2);
  await successor.commit([{ table: "rows", kind: "create", payload: null }]);
  assert.deepEqual((await f.read()).versions, state.versions);
});

test("a lease lost between two tables is not reported as a refusal", {
  timeout: 15_000,
}, async (t) => {
  const f = await setup(t);
  const lease = f.lease();
  let applied = 0;
  const confirm = lease.confirm.bind(lease);
  lease.confirm = async (epoch) => {
    if (applied) await f.steal(0);
    await confirm(epoch);
  };
  const db = await f.open();
  const writer = f.journal(db, lease, async (step, guard) => {
    applied++;
    return merge(db, step, guard);
  });
  await assert.rejects(writer.commit(steps), { code: "unavailable" });
  assert.equal(applied, 1);
});

test("a lease lost once the intent is saved leaves the write to the next holder", {
  timeout: 15_000,
}, async (t) => {
  const f = await setup(t);
  const lease = f.lease();
  const check = lease.beforeStep.bind(lease);
  lease.beforeStep = async (epoch) => {
    if (!f.puts.some((p) => p.key.endsWith("checkpoint.json"))) return check(epoch);
    assert.deepEqual((await f.read()).pending.steps, steps);
    await f.steal(0);
    await lease.renew(epoch);
  };
  const db = await f.open();
  const writer = f.journal(db, lease, async () => assert.fail("unexpected mutation"));
  await assert.rejects(writer.commit(steps), {
    code: "unavailable",
    hint: /Part of the write may be saved/,
  });
  assert.equal(lease.remainingMs(1), 0);
  assert.equal(f.puts.filter((p) => p.key.endsWith("lease.json")).at(-1)?.status, 412);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [1, 1]);
  const next = await f.open();
  await f.journal(next, f.lease(), (step, guard) => merge(next, step, guard)).recover();
  assert.equal((await f.read()).pending, undefined);
  assert.deepEqual(await Promise.all([f.rows.version(), f.sources.version()]), [2, 2]);
});

test("upkeep that fails, or runs past its limit, blocks no later write", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const upkeep: CommitStep = { table: "rows", kind: "upkeep", payload: null };
  const late = Promise.withResolvers<void>();
  const landed = Promise.withResolvers<void>();
  let fails = true;
  const writer = f.journal(db, f.lease(4_000, 2_000, 500), async (step, guard) => {
    if (step.kind === "merge") return merge(db, step, guard);
    const table = await db.openTable(step.table);
    try {
      if (fails) {
        await table.optimize();
        await table.createIndex("id");
        throw new Error("failed part way");
      }
      await late.promise;
      await table.createIndex("id");
      landed.resolve();
      return true;
    } finally {
      table.close();
    }
  });
  const write = (id: string) =>
    writer.commit([{ table: "rows", kind: "merge", payload: { id } }, upkeep], "held");
  await writer.commit([], "acquire");
  await write("one");
  fails = false;
  // Its upkeep goes on until `late`, so this returns only because the upkeep is given up.
  await write("two");
  // What it began still lands, and the next write puts the table back.
  late.resolve();
  await landed.promise;
  await write("three");
  assert.deepEqual((await f.rows.query().toArray()).map((row) => row.id).sort(), [
    "one",
    "seed",
    "three",
    "two",
  ]);
  assert.equal((await f.read()).versions.rows.version, await f.rows.version());
});

test("a lease lost during upkeep does not fail the write before it", async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const writer = f.journal(db, f.lease(), async (step, guard) => {
    if (step.kind === "merge") return merge(db, step, guard);
    await f.steal(0);
    return true;
  });
  await writer.commit([], "acquire");
  const payload = { id: "saved" };
  const upkeep = (table: string): CommitStep => ({ table, kind: "upkeep", payload: null });
  await writer.commit(
    [
      { table: "rows", kind: "merge", payload },
      { table: "sources", kind: "merge", payload },
      upkeep("rows"),
      upkeep("sources"),
    ],
    "held",
  );
  assert.equal((await f.read()).pending, undefined);
  await assert.rejects(writer.commit([], "held"), { code: "store_locked" });
});

test("a create no-op cannot claim a delayed version from a former holder", {
  timeout: 20_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const lease = f.lease();
  await f.journal(db, lease, (step, guard) => merge(db, step, guard)).commit([steps[0]!]);
  await lease.release();
  const before = (await f.read()).versions.rows;
  const successor = f.journal(await f.open(), f.lease(4_000, 2_000), async () => {
    await f.rows.add([{ id: "late" }]);
    return false;
  });
  await assert.rejects(
    successor.commit([{ table: "rows", kind: "create", payload: null }]),
    /Unexpected Lance commit version/,
  );
  assert.deepEqual((await f.read()).versions.rows, before);
  const stored = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, stored.expiresAt - Date.now() + 1));
  await f.journal(await f.open(), f.lease(), async () => false).recover();
  assert.deepEqual((await f.rows.query().toArray()).map((row) => row.id).sort(), ["fresh", "seed"]);
});

test("a table an interrupted writer created is taken over", {
  timeout: 15_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const writer = f.journal(db, f.lease(4_000, 2_000), async (step, guard) => {
    const schema = await f.rows.schema();
    guard();
    (await db.createEmptyTable(step.table, schema)).close();
    throw new Error("interrupted");
  });
  await assert.rejects(
    writer.commit([{ table: "empty", kind: "create", payload: null }]),
    /interrupted/,
  );
  const stored = await f.read("_groveindex/lease.json");
  await sleep(Math.max(0, stored.expiresAt - Date.now() + 1));
  await f.journal(await f.open(), f.lease(), async () => false).recover();
  const state = await f.read();
  assert.equal(state.epoch, 2);
  const entry = state.versions.empty;
  assert.equal(entry.version, 1);
  assert.equal(entry.epoch, 2);
});

test("a callback resuming after timeout cannot dispatch a native write", {
  timeout: 10_000,
}, async (t) => {
  const f = await setup(t);
  const db = await f.open();
  const resume = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<unknown>();
  const writer = f.journal(db, f.lease(4_000, 1_000), async (step, guard) => {
    const table = await db.openTable(step.table);
    try {
      await resume.promise;
      guard();
      await table.add([{ id: "late" }]);
      resumed.resolve(undefined);
      return true;
    } catch (error) {
      resumed.resolve(error);
      throw error;
    } finally {
      table.close();
    }
  });
  await assert.rejects(writer.commit(steps), /deadline exceeded/);
  resume.resolve();
  assert.match(String(await resumed.promise), /deadline exceeded/);
  assert.equal(await f.rows.version(), 1);
});

test("nested own __proto__ keys are rejected before intent publication", async (t) => {
  const f = await setup(t);
  const writer = f.journal(await f.open(), f.lease(), async () =>
    assert.fail("unexpected mutation"),
  );
  const payload = JSON.parse('[{"__proto__":"preserve", "id":"seed"}]');
  await assert.rejects(
    writer.commit([{ table: "rows", kind: "merge", payload }]),
    /Unsupported JSON key __proto__/,
  );
  assert.equal(
    f.puts.some((p) => p.key.endsWith("checkpoint.json")),
    false,
  );
});
