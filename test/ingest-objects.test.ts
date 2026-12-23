import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { IngestObjects } from "../src/ingest-objects.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function setup(t: TestContext) {
  const { bucket, endpoint, region, credentials, puts, collide } = await startConditionalS3(t);
  let now = 1000;
  function open(tenant = "a") {
    const objects = new IngestObjects(
      `s3://${bucket}/${tenant}`,
      {
        endpoint,
        region,
        allow_http: "true",
        aws_access_key_id: credentials.accessKeyId,
        aws_secret_access_key: credentials.secretAccessKey,
      },
      () => now,
    );
    t.after(() => objects.destroy());
    return objects;
  }
  return {
    open,
    puts,
    collide,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("one claimant wins creation and expiry takeover, renewals require the current ETag", async (t) => {
  const { open, puts, collide, advance } = await setup(t);
  const workers = [open(), open()];
  async function race() {
    collide((key) => key.startsWith("a/ingest/claims/"));
    const claims = await Promise.all(workers.map((worker) => worker.acquire("shard", 100)));
    const winners = claims.filter((claim) => claim !== undefined);
    assert.equal(winners.length, 1);
    assert.deepEqual(
      puts
        .slice(-2)
        .map((put) => put.status)
        .sort(),
      [200, 412],
    );
    return winners[0]!;
  }
  const first = await race();
  assert.ok(puts.every((put) => put.ifNoneMatch === "*"));
  advance(50);
  const worker = open();
  const renewed = await worker.renew(first, 100);
  assert.ok(renewed);
  assert.equal(renewed.token, first.token);
  assert.equal(renewed.expiresAt, 1150);
  assert.equal(puts.at(-1)?.ifMatch, first.etag);
  assert.equal(await worker.renew(first, 100), undefined);
  assert.equal(puts.at(-1)?.status, 412);
  advance(50);
  assert.equal(await worker.acquire("shard", 100), undefined);
  advance(50);
  assert.equal(await worker.renew(renewed, 100), undefined);
  const next = await race();
  assert.notEqual(next.token, first.token);
  assert.ok(puts.slice(-2).every((put) => put.ifMatch === renewed.etag));
});

test("immutable results are isolated by tenant, item and claim attempt", async (t) => {
  const { open, puts, collide, advance } = await setup(t);
  const a = open();
  const b = open("b");
  const first = await a.acquire("../other", 100);
  assert.ok(first);
  assert.ok(await b.acquire("../other", 100));
  assert.ok(await a.acquire("other", 100));
  const item = "../../b";
  const values = [Buffer.from([0, 255]), Buffer.from("second")];
  collide((key) => key.startsWith("a/ingest/staging/"));
  const staged = await Promise.all(values.map((bytes) => open().stage(item, first.token, bytes)));
  assert.equal(staged.filter(Boolean).length, 1);
  assert.ok(puts.slice(-2).every((put) => put.ifNoneMatch === "*"));
  assert.equal(await b.result(item, first.token), undefined);
  assert.equal(await a.result("b", first.token), undefined);
  advance(100);
  const next = await a.acquire("../other", 100);
  assert.ok(next);
  assert.equal(await a.result(item, next.token), undefined);
  assert.ok(await a.stage(item, next.token, Buffer.from("retry")));
  assert.deepEqual(await open().result(item, first.token), values[staged.indexOf(true)]);
  assert.deepEqual(await open().result(item, next.token), Buffer.from("retry"));
  await assert.rejects(a.stage(item, next.token, Buffer.alloc(64 * 1024 * 1024 + 1)), RangeError);
});

test("staging propagates a conditional request conflict instead of reporting a duplicate", async (t) => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(409, { "Content-Type": "application/xml" });
    res.end("<Error><Code>ConditionalRequestConflict</Code></Error>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const objects = new IngestObjects("s3://bucket/a", {
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    allow_http: "true",
    aws_access_key_id: "test",
    aws_secret_access_key: "test",
  });
  t.after(() => objects.destroy());
  await assert.rejects(objects.stage("item", randomUUID(), Buffer.from("result")), {
    name: "ConditionalRequestConflict",
  });
});

test("a reader told to wait learns an object's size before its bytes, and reads it after", async (t) => {
  const { open } = await setup(t);
  const objects = open();
  await objects.save("large", Buffer.alloc(3000, 1));
  const room = Promise.withResolvers<void>();
  const told: number[] = [];
  let read = false;
  const loading = objects.load("large", (bytes) => {
    told.push(bytes);
    return room.promise;
  });
  void loading.then(() => (read = true));
  while (!told.length) await new Promise(setImmediate);
  assert.equal(read, false);
  room.resolve();
  assert.equal((await loading)?.byteLength, 3000);
  assert.deepEqual(told, [3000]);
});
