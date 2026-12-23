import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { GroveIndexError } from "../src/errors.ts";
import { localIngestFiles } from "../src/ingest-files.ts";
import { IngestLedger, type IngestInput } from "../src/ingest-ledger.ts";
import { IngestObjects } from "../src/ingest-objects.ts";
import { IngestQueue, type IngestProcessor } from "../src/ingest-queue.ts";
import { sweepIngest } from "../src/ingest-sweep.ts";
import { LanceStore } from "../src/lance-store.ts";
import { operate, Operation } from "../src/telemetry.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const options = { embedders: [{ id: "text", revision: "1", dimension: 2 }], fields: {} };
function input(id: string): Omit<IngestInput, "job"> {
  return {
    id,
    collection: "default",
    operation: "put",
    format: "1",
    embedder: "text@1",
    details: { a: 1, b: 2 },
  };
}

it("prices once, resumes staged output, isolates poison and deduplicates a finished resend", async (t) => {
  const dir = await tempDir("queue");
  t.after(async () => {
    await cleanup(dir);
  });
  let store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  let now = 1000;
  const open = () => new IngestQueue(store, { now: () => now });
  let queue = open();
  const items = [input("good"), input("bad")];
  const [job, duplicate] = await Promise.all([queue.submit(items), open().submit(items)]);
  assert.equal(job, duplicate);
  const events: string[] = [];
  const processor: IngestProcessor = {
    async price(rows) {
      events.push("price");
      assert.deepEqual(
        rows.map((r) => r.id),
        ["good", "bad"],
      );
      return { usd: 0.03 };
    },
    async process(row) {
      events.push(row.id);
      assert.deepEqual(row.details, { a: 1, b: 2 });
      if (row.id === "bad") throw new GroveIndexError("decode_failed", "Bad data.");
      return Buffer.from("ready");
    },
    async publish(results) {
      events.push("publish");
      assert.deepEqual(
        results.map((r) => [r.item.id, r.bytes.toString()]),
        [["good", "ready"]],
      );
    },
  };
  assert.equal((await queue.step(job, processor)).embedded, 1);
  assert.deepEqual(events, ["price", "good", "bad"]);
  store.close();
  store = await LanceStore.open(dir, options);
  queue = open();
  assert.deepEqual(await queue.recover(), [job]);
  const published = await queue.step(job, processor);
  assert.equal(published.committed, 1);
  assert.equal(published.embedded, 0);
  assert.equal(published.nextAt, 2000);
  assert.deepEqual((await queue.status(job)).price, { usd: 0.03 });
  await queue.control(job, "pause");
  now = 2000;
  assert.deepEqual(await queue.recover(), []);
  assert.equal((await queue.step(job, processor)).outcome, "paused");
  await queue.control(job, "resume");
  assert.equal((await queue.step(job, processor)).nextAt, 4000);
  now = 3999;
  assert.equal((await queue.step(job, processor)).failed, 0);
  now++;
  await queue.step(job, processor);
  const final = await queue.status(job);
  assert.equal(final.outcome, "failed");
  assert.equal(final.failed, 1);
  assert.deepEqual(final.errors, [
    { id: "bad", error: { code: "decode_failed", message: "Bad data." } },
  ]);
  assert.equal(
    await queue.submit(items.map((item) => ({ ...item, details: { b: 2, a: 1 } }))),
    job,
  );
  await queue.step(job, processor);
  assert.deepEqual(await queue.status(job), final);
  assert.equal((await new IngestLedger(store).read()).length, 2);
  assert.deepEqual(events, ["price", "good", "bad", "publish", "bad", "bad"]);
});

it("stores a submission whole or not at all, and cancels it whole", async (t) => {
  const store = await localStore(t);
  const queue = new IngestQueue(store);
  const items = Array.from({ length: 130 }, (_, i) => input(String(i)));
  const write = store.putIngest.bind(store);
  store.putIngest = () => {
    throw new Error("interrupted");
  };
  await assert.rejects(queue.submit(items), /interrupted/);
  store.putIngest = write;
  const ledger = new IngestLedger(store);
  assert.deepEqual(await ledger.read(), []);
  const job = await queue.submit(items);
  const later = await queue.submit([input("75")]);
  assert.deepEqual(await queue.recover(), [job, later]);
  assert.equal(await queue.submit(items), job);
  assert.deepEqual(
    (await ledger.read(job)).map((r) => [r.sequence, r.id]),
    items.map((item, i) => [i + 1, item.id]),
  );
  assert.equal((await ledger.read(later))[0]!.sequence, 131);
  assert.equal((await queue.control(job, "cancel")).cancelled, 130);
  assert.equal((await queue.control(job, "resume")).outcome, "cancelled");
  assert.deepEqual(await queue.recover(), [later]);
});

async function remoteStore(t: TestContext) {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/queue`;
  const store = await LanceStore.open(uri, { ...options, remote: true, storageOptions });
  t.after(() => store.close());
  return { store, uri, storageOptions };
}

it("takes over an expired S3 shard and fences late results before publishing once", {
  timeout: 90000,
}, async (t) => {
  const { store, uri, storageOptions } = await remoteStore(t);
  let now = 1000;
  function open() {
    const objects = new IngestObjects(uri, storageOptions, () => now);
    t.after(() => objects.destroy());
    return new IngestQueue(store, { objects, now: () => now, ttlMs: 1000 });
  }
  const queue = open();
  const job = await queue.submit([input("doc")]);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const published: string[] = [];
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process(item, renew) {
      if (item.attempts === 1) {
        started.resolve();
        await gate.promise;
        return Buffer.from("late");
      }
      await renew();
      return Buffer.from("recovered");
    },
    async publish(results) {
      const text = results[0]!.bytes.toString();
      published.push(text);
      await store.upsert([
        {
          key: "doc",
          tree: "default",
          id: "doc",
          uri: "doc:doc",
          path: "doc",
          sha256: text,
          view: "",
          viewKind: "text",
          text,
          fields: {},
          vectors: {},
        },
      ]);
    },
  };
  const first = queue.step(job, processor);
  await started.promise;
  const next = open();
  now = 1999;
  assert.equal((await next.step(job, processor)).embedded, 0);
  now++;
  assert.equal((await next.step(job, processor)).embedded, 1);
  gate.resolve();
  await first;
  assert.equal((await next.step(job, processor)).committed, 1);
  assert.equal(await next.submit([input("doc")]), job);
  await next.step(job, processor);
  assert.deepEqual(published, ["recovered"]);
  assert.deepEqual(
    (await store.query({ limit: 10 })).map((r) => r.row.text),
    ["recovered"],
  );
  assert.equal((await new IngestLedger(store).read(job))[0]!.attempts, 2);
});

it("pauses mid-shard without charging unstarted work and cancels staged output", async (t) => {
  const dir = await tempDir("queue");
  t.after(async () => {
    await cleanup(dir);
  });
  const store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  let now = 100;
  const queue = new IngestQueue(store, { now: () => now, ttlMs: 100 });
  const job = await queue.submit([input("a"), input("b")]);
  const processed: string[] = [];
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process(item, renew) {
      processed.push(item.id);
      now += 40;
      await renew();
      now += 65;
      await queue.control(job, "pause");
      return Buffer.from("done");
    },
    async publish() {
      assert.fail("cancelled result published");
    },
  };
  const status = await queue.step(job, processor);
  assert.equal(status.outcome, "paused");
  assert.equal(status.embedded, 1);
  assert.deepEqual(
    (await new IngestLedger(store).read(job)).map((row) => row.attempts),
    [1, 0],
  );
  assert.equal((await queue.control(job, "cancel")).cancelled, 2);
  assert.equal((await queue.step(job, processor)).outcome, "cancelled");
  assert.deepEqual(processed, ["a"]);
  for (const row of await new IngestLedger(store).read(job))
    assert.ok(!Object.hasOwn(row.details as object, "output"));
});

it("reports takeovers, rate limits, staged bytes and commit lag to the operation of a step", async (t) => {
  const dir = await tempDir("queue");
  t.after(() => cleanup(dir));
  const store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  let now = 100;
  const queue = new IngestQueue(store, { now: () => now, ttlMs: 100 });
  const job = await queue.submit([input("a")]);
  let fail: Error | undefined;
  const processor: IngestProcessor = {
    price: async () => ({ usd: 0 }),
    async process() {
      if (!fail) {
        now += 200;
        throw new Error("stopped");
      }
      if (fail.message) throw fail;
      return Buffer.from("done");
    },
    publish: async () => {},
  };
  const step = async () => {
    const op = new Operation();
    await operate(op, () => queue.step(job, processor));
    return op;
  };
  assert.equal((await step()).takeovers, 0);
  fail = new GroveIndexError("rate_limited", "Slow down.");
  const limited = await step();
  assert.deepEqual([limited.takeovers, limited.pauses, limited.outcome], [1, 1, "rate_limited"]);
  fail = new Error("");
  now += 60_000;
  await step();
  const { states, stagedBytes, oldest } = await store.ingestBacklog();
  assert.deepEqual([states, stagedBytes], [{ embedded: 1 }, 4]);
  assert.ok(oldest);
  now += 5000;
  const folded = await step();
  assert.deepEqual([folded.commitLag, folded.usage], [[5], { documents: 1 }]);
  assert.deepEqual(await store.ingestBacklog(), {
    states: { committed: 1 },
    oldest: undefined,
    stagedBytes: 0,
  });
});

it("waits for a service that is busy or down without using up a document's tries", async (t) => {
  const dir = await tempDir("queue");
  t.after(() => cleanup(dir));
  const store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  let now = Date.now();
  const queue = new IngestQueue(store, { now: () => now });
  const job = await queue.submit([input("a")]);
  let error: GroveIndexError | undefined;
  const processor: IngestProcessor = {
    price: async () => ({ usd: 0 }),
    process: async () => {
      if (error) throw error;
      return Buffer.from("done");
    },
    publish: async () => {},
  };
  const waits = async () => (await queue.step(job, processor)).nextAt! - now;
  for (let i = 0; i < 4; i++) {
    error = new GroveIndexError("rate_limited", "Busy.", { details: { retryAfterMs: 40_000 } });
    assert.equal(await waits(), 40_000);
    now += 40_000;
    error = new GroveIndexError("remote_failed", "Down.", { details: { status: 503 } });
    assert.equal(await waits(), 10_000);
    now += 10_000;
  }
  assert.equal((await queue.status(job)).outcome, "running");
  // A service that still fails after a day fails because of the document, and the job can end.
  now += 24 * 60 * 60_000;
  for (let i = 0; i < 3; i++) {
    await queue.step(job, processor);
    now += 10_000;
  }
  assert.equal((await queue.status(job)).outcome, "failed");
});

it("isolates repeated expiry from healthy neighbours and discards folded output", async (t) => {
  const dir = await tempDir("queue");
  t.after(async () => {
    await cleanup(dir);
  });
  const store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  let now = 100;
  const queue = new IngestQueue(store, { now: () => now, ttlMs: 100 });
  const job = await queue.submit([input("stuck"), input("healthy"), input("old")]);
  const newer = await queue.submit([input("old")], "newer");
  const published: string[] = [];
  const processed: string[] = [];
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process(item) {
      processed.push(item.id);
      if (item.id === "stuck") {
        now += 101;
        throw new Error("stopped");
      }
      return Buffer.from(item.id);
    },
    async publish(results) {
      published.push(...results.map(({ bytes }) => bytes.toString()));
    },
  };
  for (let i = 0; i < 6; i++) await queue.step(job, processor);
  assert.deepEqual(processed, ["stuck", "stuck", "stuck", "healthy", "old"]);
  assert.deepEqual(published, ["healthy"]);
  // It waits for the newer one to end, and is then replaced.
  assert.equal((await queue.step(job, processor)).waits, true);
  while ((await queue.step(newer, processor)).outcome === "running");
  assert.equal((await queue.step(job, processor)).outcome, "failed");
  assert.deepEqual(published, ["healthy", "old"]);
  const rows = await new IngestLedger(store).read(job);
  assert.deepEqual(
    rows.map((r) => [r.state, r.attempts]),
    [
      ["failed", 3],
      ["committed", 1],
      ["superseded", 1],
    ],
  );
  assert.equal(rows[0]!.error?.code, "deadline_exceeded");
  for (const row of rows) assert.ok(!Object.hasOwn(row.details as object, "output"));
});

async function localStore(t: TestContext) {
  const dir = await tempDir("queue");
  const store = await LanceStore.open(dir, options);
  t.after(async () => {
    await store.close();
    await cleanup(dir);
  });
  return store;
}

it("preserves a third-attempt success when the next item expires", async (t) => {
  const store = await localStore(t);
  let now = 1000;
  const queue = new IngestQueue(store, { now: () => now, ttlMs: 100 });
  const job = await queue.submit([input("good"), input("stalled")]);
  const calls: string[] = [];
  const published: string[] = [];
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process(item) {
      calls.push(item.id);
      if (item.attempts < 3) throw new Error("temporary");
      if (item.id === "stalled") {
        now += 101;
        throw new Error("stopped");
      }
      return Buffer.from(item.id);
    },
    async publish(results) {
      published.push(...results.map(({ bytes }) => bytes.toString()));
    },
  };
  for (let i = 0; i < 6; i++) {
    await queue.step(job, processor);
    now += 2000;
  }
  assert.deepEqual(calls, ["good", "stalled", "good", "stalled", "good", "stalled"]);
  assert.deepEqual(published, ["good"]);
  assert.deepEqual(
    (await new IngestLedger(store).read(job)).map((row) => [
      row.state,
      row.attempts,
      row.error?.code,
    ]),
    [
      ["committed", 3, undefined],
      ["failed", 3, "deadline_exceeded"],
    ],
  );
});

it("reads the same number of records at every step, however long the job", async (t) => {
  const store = await localStore(t);
  const queue = new IngestQueue(store);
  const read = store.ingestRows.bind(store);
  let reads: number[] = [];
  store.ingestRows = async (filter) => {
    const rows = await read(filter);
    reads.push(rows.length);
    return rows;
  };
  const processor: IngestProcessor = {
    price: async () => "unknown",
    process: async (item) => Buffer.from(item.id),
    publish: async () => {},
  };
  const run = async (count: number) => {
    const job = await queue.submit(Array.from({ length: count }, (_, i) => input(`${count}/${i}`)));
    let steps = 0;
    const most: number[] = [];
    for (;;) {
      reads = [];
      const { outcome } = await queue.step(job, processor);
      if (outcome !== "running") break;
      if (steps++) most.push(reads.reduce((a, b) => a + b, 0));
    }
    return { steps, most: Math.max(...most) };
  };
  const short = await run(128);
  const long = await run(512);
  assert.deepEqual([short.steps, long.steps], [3, 15]);
  assert.ok(long.most <= short.most, `${long.most} records in a step, not ${short.most}`);
});

it("deletes results once they are published, replaced or cancelled", async (t) => {
  const store = await localStore(t);
  const queue = new IngestQueue(store);
  const processor: IngestProcessor = {
    price: async () => "unknown",
    process: async (item) => Buffer.from(item.id),
    publish: async () => {},
  };
  const waiting = async () => {
    let files = 0;
    for await (const _ of localIngestFiles(store.dir).list()) files++;
    return files;
  };
  const job = await queue.submit([input("a"), input("b")], undefined, {});
  await queue.step(job, processor);
  assert.equal(await waiting(), 2);
  await new IngestLedger(store).supersede("default", ["b"]);
  while ((await queue.step(job, processor)).outcome === "running");
  assert.equal(await waiting(), 0);
  const cancelled = await queue.submit([input("c")]);
  await queue.step(cancelled, processor);
  assert.equal(await waiting(), 1);
  await queue.control(cancelled, "cancel");
  assert.equal(await waiting(), 0);
});

it("forgets a job a month after it was sent, unless an earlier one is open", async (t) => {
  const store = await localStore(t);
  let now = Date.now();
  const queue = new IngestQueue(store, { now: () => now });
  const processor: IngestProcessor = {
    price: async () => "unknown",
    process: async (item) => Buffer.from(item.id),
    publish: async () => {},
  };
  const run = async (id: string) => {
    const job = await queue.submit([input(id)], undefined, {});
    while ((await queue.step(job, processor)).outcome === "running");
    return job;
  };
  const first = await run("first");
  const open = await queue.submit([input("open")], undefined, {});
  const kept = await run("kept");
  now += 31 * 24 * 60 * 60_000;
  await run("last");
  await assert.rejects(queue.status(first), { code: "not_found" });
  assert.equal((await queue.status(kept)).committed, 1);
  assert.equal((await queue.status(open)).outcome, "running");
});

async function remoteQueues(t: TestContext) {
  const { store, uri, storageOptions } = await remoteStore(t);
  const clock = { now: 1000 };
  const now = () => clock.now;
  function open() {
    const objects = new IngestObjects(uri, storageOptions, now);
    t.after(() => objects.destroy());
    return { objects, queue: new IngestQueue(store, { objects, now, ttlMs: 1000 }) };
  }
  return { store, clock, first: open().queue, next: open() };
}

it("skips a renewed S3 shard to process the next due item", { timeout: 90000 }, async (t) => {
  const { clock, first, next } = await remoteQueues(t);
  const job = await first.submit(Array.from({ length: 65 }, (_, i) => input(String(i))));
  const calls: string[] = [];
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process(item, renew) {
      calls.push(item.id);
      if (item.id === "0") {
        clock.now = 1800;
        await renew();
        clock.now = 2000;
        await next.queue.step(job, processor);
        clock.now = 2801;
      }
      return Buffer.from(item.id);
    },
    async publish() {},
  };
  await first.step(job, processor);
  assert.deepEqual(calls, ["0", "64"]);
  assert.equal((await first.status(job)).embedded, 1);
});

it("fences staged S3 output when the claim expires waiting for the writer", {
  timeout: 90000,
}, async (t) => {
  const { store, clock, first, next } = await remoteQueues(t);
  const job = await first.submit([input("doc")]);
  const slot = store.writerSlot.bind(store);
  let acquired = false;
  const processor: IngestProcessor = {
    async price() {
      return "unknown";
    },
    async process() {
      const [item] = await new IngestLedger(store).read(job);
      const { shard } = item!.details as { shard: string };
      store.writerSlot = async () => {
        store.writerSlot = slot;
        clock.now = 3000;
        acquired = !!(await next.objects.acquire(shard, 1000));
        return slot();
      };
      return Buffer.from("stale");
    },
    async publish() {
      assert.fail("published stale output");
    },
  };
  await first.step(job, processor);
  assert.equal(acquired, true);
  assert.equal((await first.status(job)).embedded, 0);
  await next.queue.step(job, processor);
});

it("keeps its claim while the writer is slow, and charges no document for the wait", {
  timeout: 90000,
}, async (t) => {
  const { store, uri, storageOptions } = await remoteStore(t);
  const objects = new IngestObjects(uri, storageOptions);
  t.after(() => objects.destroy());
  const queue = new IngestQueue(store, { objects, ttlMs: 2000, beatMs: 200 });
  const job = await queue.submit([input("a"), input("b")]);
  const slot = store.writerSlot.bind(store);
  const processor: IngestProcessor = {
    price: async () => "unknown",
    async process(item) {
      if (item.id === "b")
        store.writerSlot = async () => {
          store.writerSlot = slot;
          await setTimeout(3500);
          return slot();
        };
      return Buffer.from(item.id);
    },
    publish: async () => {},
  };
  assert.equal((await queue.step(job, processor)).embedded, 2);
  assert.deepEqual(
    (await new IngestLedger(store).read(job)).map((row) => row.attempts),
    [1, 1],
  );
});

it("sweeps the results a worker left when it stopped right after publishing them", async (t) => {
  const store = await localStore(t);
  const files = localIngestFiles(store.dir);
  let stopped = false;
  const processor: IngestProcessor = {
    price: async () => "unknown",
    process: async (item) => Buffer.from(item.id),
    publish: async () => {},
  };
  const queue = new IngestQueue(store);
  const { results } = queue as unknown as { results: { discard(): Promise<void> } };
  results.discard = async () => {
    stopped = true;
    throw new Error("stopped");
  };
  const job = await queue.submit([input("a"), input("b")]);
  await queue.step(job, processor);
  await assert.rejects(queue.step(job, processor), { message: "stopped" });
  assert.ok(stopped);
  const next = new IngestQueue(store);
  while ((await next.step(job, processor)).outcome === "running");
  assert.equal((await next.status(job)).committed, 2);
  const waiting = async () => {
    let count = 0;
    for await (const _ of files.list()) count++;
    return count;
  };
  assert.equal(await waiting(), 2);
  assert.ok(await sweepIngest(store, files, Date.now() + 1000, Date.now()));
  assert.equal(await waiting(), 0);
});

it("records a bucket's results together and adopts those a lost worker finished", {
  timeout: 90000,
}, async (t) => {
  const { store, clock, first, next } = await remoteQueues(t);
  const job = await first.submit(["a", "b", "c", "d"].map(input));
  const puts: string[] = [];
  const published: string[] = [];
  const processor = (stall?: string): IngestProcessor => ({
    async price() {
      return "unknown";
    },
    async process(item) {
      puts.push(`${item.id}${item.attempts}`);
      if (item.id === stall) {
        clock.now += 1100;
        throw new Error("stopped");
      }
      return Buffer.from(item.id);
    },
    async publish(results) {
      published.push(...results.map(({ bytes }) => bytes.toString()));
    },
  });
  // The claim is lost during c, before anything but the claim itself was recorded.
  assert.equal((await first.step(job, processor("c"))).embedded, 0);
  assert.equal((await next.queue.step(job, processor())).embedded, 3);
  while ((await next.queue.step(job, processor())).outcome === "running");
  assert.deepEqual(puts, ["a1", "b1", "c1", "c2", "d1"]);
  assert.deepEqual(published.sort(), ["a", "b", "c", "d"]);
  assert.deepEqual(
    (await new IngestLedger(store).read(job)).map((row) => [row.state, row.attempts]),
    [
      ["committed", 1],
      ["committed", 1],
      ["committed", 2],
      ["committed", 1],
    ],
  );
});

it("keeps a result whose document is sent again between the look and the commit", async (t) => {
  const dir = await tempDir("queue");
  t.after(() => cleanup(dir));
  const store = await LanceStore.open(dir, options);
  t.after(() => store.close());
  const queue = new IngestQueue(store);
  const published: string[] = [];
  const processor: IngestProcessor = {
    price: async () => ({ usd: 0 }),
    process: async (item) => {
      if (item.job !== earlier) throw new GroveIndexError("rate_limited", "Busy.");
      return Buffer.from("staged");
    },
    async publish(results) {
      published.push(...results.map(({ bytes }) => bytes.toString()));
    },
  };
  const earlier = await queue.submit([input("a")]);
  assert.equal((await queue.step(earlier, processor)).embedded, 1);
  let later = "";
  const look = store.laterIngest.bind(store);
  store.laterIngest = async (items) => {
    const seen = await look(items);
    later ||= await queue.submit([input("a")], "later");
    return seen;
  };
  const held = await queue.step(earlier, processor);
  assert.deepEqual([held.outcome, held.embedded, held.committed], ["running", 1, 0]);
  assert.equal((await queue.step(earlier, processor)).waits, true);
  assert.equal((await queue.step(later, processor)).outcome, "running");
  assert.deepEqual(published, []);
  await queue.control(later, "cancel");
  assert.equal((await queue.step(earlier, processor)).committed, 1);
  assert.deepEqual(published, ["staged"]);
});

it("tries items together once, and after a crash one by one until the one behind it has failed", {
  timeout: 60_000,
}, async (t) => {
  const store = await localStore(t);
  let now = 1000;
  const open = () => new IngestQueue(store, { now: () => now, ttlMs: 1000 });
  const ids = Array.from({ length: 12 }, (_, i) => `d${i}`);
  const job = await open().submit(ids.map(input));
  let running = 0;
  let most = 0;
  const tried: string[] = [];
  // A worker that dies on d3: what it had begun never ends, and what had ended is stored.
  const worker = () => {
    const died = Promise.withResolvers<never>();
    let dead = false;
    const processor: IngestProcessor = {
      price: async () => "unknown",
      together: () => true,
      async process(item) {
        tried.push(item.id);
        most = Math.max(most, ++running);
        await setTimeout(item.id === "d3" ? 20 : 5);
        if (item.id === "d3") {
          dead = true;
          running = 0;
          died.reject(new Error("died"));
        }
        if (dead) return new Promise<never>(() => {});
        running--;
        return Buffer.from(item.id);
      },
      publish: async () => {},
    };
    return { processor, died: died.promise };
  };
  const step = async () => {
    const { processor, died } = worker();
    await Promise.race([open().step(job, processor), died]).catch((error) => {
      assert.equal(error.message, "died");
      now += 1001;
    });
  };
  await step();
  assert.equal(most, 8);
  assert.deepEqual(tried.toSorted(), ids.slice(0, 8));
  most = 0;
  for (let i = 0; i < 40 && (await open().status(job)).outcome === "running"; i++) {
    await step();
    now += 10;
  }
  const status = await open().status(job);
  assert.equal(most, 1);
  assert.deepEqual([status.committed, status.failed], [11, 1]);
  assert.deepEqual(
    status.errors.map(({ id }) => id),
    ["d3"],
  );
  assert.equal(tried.filter((id) => id === "d3").length, 3);
});

it("pauses between groups of items, and charges only those it began", async (t) => {
  const store = await localStore(t);
  let now = 1000;
  const queue = new IngestQueue(store, { now: () => now });
  const job = await queue.submit(Array.from({ length: 10 }, (_, i) => input(`d${i}`)));
  const status = await queue.step(job, {
    price: async () => "unknown",
    together: () => true,
    async process(item) {
      if (item.id === "d0") {
        await queue.control(job, "pause");
        // Results are recorded together for ten seconds, and a pause is seen as they are.
        now += 10_000;
      }
      return Buffer.from(item.id);
    },
    publish: async () => assert.fail("published while paused"),
  });
  assert.deepEqual([status.outcome, status.embedded], ["paused", 8]);
  assert.deepEqual(
    (await new IngestLedger(store).read(job)).map(({ attempts }) => attempts),
    [1, 1, 1, 1, 1, 1, 1, 1, 0, 0],
  );
});

it("prices a job again when the process ended while it did", async (t) => {
  const store = await localStore(t);
  const job = await new IngestQueue(store).submit([input("a")]);
  const began = Promise.withResolvers<void>();
  const process = async () => Buffer.from("a");
  void new IngestQueue(store).step(job, {
    process,
    publish: async () => {},
    price: () => {
      began.resolve();
      return new Promise<never>(() => {});
    },
  });
  await began.promise;
  const queue = new IngestQueue(store);
  assert.equal((await queue.status(job)).price, undefined);
  await queue.step(job, { process, publish: async () => {}, price: async () => ({ usd: 2 }) });
  const { price, embedded } = await queue.status(job);
  assert.deepEqual([price, embedded], [{ usd: 2 }, 1]);
});
