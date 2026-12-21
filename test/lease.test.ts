import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { GroveIndexError } from "../src/errors.ts";
import { S3Lease, s3Root } from "../src/lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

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
  const lease = (root = uri, duration?: number, step?: number) => {
    const instance = new S3Lease(root, options, duration, step);
    t.after(() => instance.destroy());
    return instance;
  };
  const { client } = s3Root(uri, options);
  t.after(() => client.destroy());
  const target = { Bucket: bucket, Key: "index/_groveindex/lease.json" };
  return {
    uri,
    lease,
    puts,
    collide: () => collide((key) => key === target.Key),
    async read() {
      const result = await client.send(new GetObjectCommand(target));
      return JSON.parse(await result.Body!.transformToString());
    },
    seed: (value: unknown) =>
      client.send(new PutObjectCommand({ ...target, Body: JSON.stringify(value) })),
  };
}

function locked(error: unknown) {
  assert.ok(error instanceof GroveIndexError);
  assert.equal(error.code, "store_locked");
  assert.ok(Number(error.details.retryAfterMs) > 0);
  return true;
}

test("lease keys preserve literal percent signs and decode encoded prefixes once", async (t) => {
  const { uri, lease, puts } = await setup(t);
  const root = new URL("/", uri).href;
  for (const prefix of ["100%", "space%20here", "100%+%2520"]) {
    assert.equal(await lease(root + prefix).acquire(), 1);
  }
  assert.deepEqual(
    puts.map((put) => put.key),
    [
      "100%/_groveindex/lease.json",
      "space here/_groveindex/lease.json",
      "100%+%20/_groveindex/lease.json",
    ],
  );
});

test("first takeover attempt spaces its PUT after release", async (t) => {
  const { lease, puts } = await setup(t);
  const holder = lease();
  await holder.acquire();
  await holder.release();
  const released = Date.now();
  assert.equal(await lease().acquire(), 2);
  assert.ok(Date.now() - released >= 1_000);
  assert.deepEqual(
    puts.map((put) => put.status),
    [200, 200, 200],
  );
});

test("a malformed winner preserves both the renewal conflict and lookup failure", async (t) => {
  const { lease, seed } = await setup(t);
  const holder = lease();
  const epoch = await holder.acquire();
  await seed({ epoch: epoch + 1 });
  await assert.rejects(holder.renew(epoch), (error: unknown) => {
    assert.ok(locked(error));
    assert.ok(error instanceof GroveIndexError && error.cause instanceof AggregateError);
    assert.deepEqual(
      error.cause.errors.map((cause) => cause.name),
      ["PreconditionFailed", "ZodError"],
    );
    return true;
  });
  assert.equal(holder.remainingMs(epoch), 0);
});

test("one creator per root, paced release and a new epoch after a takeover race", async (t) => {
  const { lease, uri, puts, collide, read } = await setup(t);
  const a = lease();
  const b = lease(uri + "/");
  collide();
  const first = await Promise.allSettled([a.acquire(), b.acquire()]);
  assert.deepEqual(
    puts.map((p) => [p.ifNoneMatch, p.status]),
    [
      ["*", 200],
      ["*", 412],
    ],
  );
  const [winner, loser] = first[0].status === "fulfilled" ? [a, b] : [b, a];
  const failed = first.find((result) => result.status === "rejected");
  assert.ok(locked(failed?.reason));
  assert.ok(failed?.reason.details.retryAfterMs > 30_000);
  assert.equal((await read()).holder, winner.holder);
  await assert.rejects(loser.acquire(), locked);
  assert.equal(puts.length, 2);
  assert.equal(await lease(uri + "-other").acquire(), 1);
  await winner.release();
  const expired = await read();
  assert.equal(expired.epoch, 1);
  assert.ok(expired.expiresAt <= Date.now());
  assert.ok(puts.at(-1)?.ifMatch);
  collide();
  const second = await Promise.allSettled([loser.acquire(), lease().acquire()]);
  assert.equal(second.find((result) => result.status === "fulfilled")?.value, 2);
  assert.ok(locked(second.find((result) => result.status === "rejected")?.reason));
  assert.deepEqual(
    puts.slice(-2).map((p) => p.status),
    [200, 412],
  );
  assert.ok(puts.at(-1)?.ifMatch);
  assert.equal(puts.at(-1)?.ifMatch, puts.at(-2)?.ifMatch);
});

test("a step needs its full budget and successive renewals are paced", async (t) => {
  const { lease, puts, read } = await setup(t);
  const a = lease(undefined, 5_000, 4_500);
  const epoch = await a.acquire();
  await a.beforeStep(epoch);
  assert.equal(puts.length, 1);
  const first = await read();
  await sleep(510);
  await a.beforeStep(epoch);
  const second = await read();
  assert.ok(second.expiresAt - first.expiresAt > 1_000);
  assert.ok(a.remainingMs(epoch) > a.stepMs);
  await a.renew(epoch);
  const third = await read();
  assert.ok(third.expiresAt - second.expiresAt > 1_000);
  assert.equal(third.epoch, epoch);
  assert.equal(third.holder, a.holder);
  assert.ok(puts.slice(1).every((p) => p.ifMatch));
});

test("a stale renewal drops ownership and cannot publish further steps or release", async (t) => {
  const { lease, puts, seed, read } = await setup(t);
  const a = lease();
  const epoch = await a.acquire();
  const replacement = { holder: randomUUID(), epoch: epoch + 1, expiresAt: Date.now() + 60_000 };
  await seed(replacement);
  await assert.rejects(a.renew(epoch), locked);
  assert.equal(puts.at(-1)?.status, 412);
  assert.equal(a.remainingMs(epoch), 0);
  await assert.rejects(a.beforeStep(epoch), locked);
  await a.release();
  assert.equal(puts.length, 3);
  assert.deepEqual(await read(), replacement);
});

test("expiry permits takeover without release and a stale epoch cannot invalidate a new one", async (t) => {
  const { lease, puts } = await setup(t);
  const a = lease(undefined, 1_200, 500);
  const epoch = await a.acquire();
  await sleep(a.remainingMs(epoch) + 1);
  await assert.rejects(a.renew(epoch), locked);
  assert.equal(puts.length, 1);
  assert.equal(await a.acquire(), epoch + 1);
  await assert.rejects(a.renew(epoch), locked);
  assert.ok(a.remainingMs(epoch + 1) > 0);
  assert.ok(puts[1]?.ifMatch);
});

test("invalid records and exhausted epochs cannot be replaced", async (t) => {
  const { lease, puts, seed } = await setup(t);
  const a = lease();
  await seed({ epoch: 5 });
  await assert.rejects(a.acquire(), locked);
  await seed({ holder: randomUUID(), epoch: Number.MAX_SAFE_INTEGER, expiresAt: 0 });
  await assert.rejects(a.acquire(), locked);
  assert.equal(puts.length, 2);
});

test("closing during a paced renewal prevents further writes", async (t) => {
  const { lease, puts } = await setup(t);
  const a = lease();
  const epoch = await a.acquire();
  const pending = a.renew(epoch);
  a.destroy();
  await assert.rejects(pending, locked);
  assert.equal(a.remainingMs(epoch), 0);
  await assert.rejects(a.acquire(), locked);
  assert.equal(puts.length, 1);
});
