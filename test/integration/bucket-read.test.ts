import assert from "node:assert/strict";
import { on, once } from "node:events";
import fs, { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { download, get, readCurrent } from "../../src/bucket-copy.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

// The real SDK talks to a local HTTP responder so the test can stop a body at any byte.
async function setup(t: TestContext) {
  const dir = await tempDir("bucket-read");
  cleanupLast(t, dir);
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const bucket = copyBucket({
    uri: "s3://bucket/copy",
    options: { endpoint: `http://127.0.0.1:${port}` },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: "test", SECRET: "test" },
  });
  const requests = on(server, "request");
  t.after(async () => {
    bucket.close();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const next = async () => (await requests.next()).value![1] as ServerResponse;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return { bucket, next, path: join(dir, "file") };
}

const timeout = 10_000;

test("idle time bounds a record, and every piece renews the large file timer", {
  timeout,
}, async (t) => {
  const { bucket, next, path } = await setup(t);
  const record = get(bucket, "record");
  const silent = await next();
  const ended = once(silent, "close");
  t.mock.timers.tick(5_000);
  await ended;
  (await next()).end("record");
  assert.equal((await record).toString(), "record");

  // Node's mock timers do not implement refresh, so observe each renewal directly.
  const timers = t.mock.method(globalThis, "setTimeout");
  const bytes = Buffer.alloc(2 ** 20, 1);
  const file = download(bucket, "file", path, { size: bytes.length });
  const reply = await next();
  const timer = timers.mock.calls.find((c) => c.arguments[1] === 60_000)!.result!;
  const renewed = t.mock.method(timer, "refresh");
  reply.setHeader("content-length", bytes.length);
  for (let i = 0; i < 3; i++) {
    reply.write(bytes.subarray(i, i + 1));
    await until(async () => renewed.mock.callCount() === i + 1);
  }
  reply.end(bytes.subarray(3));
  await file;
  assert.deepEqual(await readFile(path), bytes);
});

test("idle time excludes the final disk sync", { timeout }, async (t) => {
  const { bucket, next, path } = await setup(t);
  const sync = fs.fsync;
  const flush = t.mock.method(fs, "fsync", (...args: Parameters<typeof sync>) => {
    t.mock.timers.tick(60_001);
    sync(...args);
  });
  const file = download(bucket, "file", path, { size: 4 });
  (await next()).end("good");
  await Promise.race([file, next().then(() => assert.fail("retried a complete response"))]);
  assert.equal(flush.mock.callCount(), 1);
  assert.equal(await readFile(path, "utf8"), "good");
});

for (const idle of [5_000, 60_000]) {
  test(`a silent bucket fails after three ${idle} ms idle intervals`, { timeout }, async (t) => {
    const { bucket, next, path } = await setup(t);
    const timers = t.mock.method(globalThis, "setTimeout");
    const read = idle === 5_000 ? get(bucket, "record") : download(bucket, "file", path);
    const failure = assert.rejects(read, {
      code: "unavailable",
      message: "The bucket did not answer in time.",
    });
    for (let i = 0; i < 3; i++) {
      const reply = await next();
      const ended = once(reply, "close");
      assert.equal(timers.mock.calls.filter((c) => c.arguments[1] === idle).length, i + 1);
      t.mock.timers.tick(idle);
      await ended;
    }
    await failure;
  });
}

test("a silent bucket also reports a timeout for current", { timeout }, async (t) => {
  const { bucket, next } = await setup(t);
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 5000);
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const failure = assert.rejects(readCurrent(bucket), {
    code: "unavailable",
    message: "The bucket did not answer in time.",
  });
  for (let i = 0; i < 3; i++) {
    const reply = await next();
    const ended = once(reply, "close");
    deadlines[i]!.abort();
    await ended;
  }
  await failure;
});

for (const pause of [false, true]) {
  test(`closing interrupts a ${pause ? "retry pause" : "hung body"}`, { timeout }, async (t) => {
    const { bucket, next } = await setup(t);
    const closed = new AbortController();
    const reason = new Error("closed");
    const timers = t.mock.method(globalThis, "setTimeout");
    const failure = assert.rejects(
      get(bucket, "record", closed.signal),
      pause ? { name: "AbortError", cause: reason } : reason,
    );
    const reply = await next();
    const ended = once(reply, "close");
    const timer = timers.mock.calls.find((c) => c.arguments[1] === 5_000)!.result!;
    const renewed = t.mock.method(timer, "refresh");
    reply.write("partial");
    await until(async () => renewed.mock.callCount() === 1);
    if (pause) {
      // The socket can close before the pipeline has unwound and the pause starts.
      const waiting = Promise.withResolvers<void>();
      const listen = closed.signal.addEventListener.bind(closed.signal);
      t.mock.method(closed.signal, "addEventListener", (...args: Parameters<typeof listen>) => {
        listen(...args);
        waiting.resolve();
      });
      t.mock.timers.tick(5_000);
      await waiting.promise;
    }
    closed.abort(reason);
    await ended;
    await failure;
  });
}

for (const check of ["length", "checksum", "success"]) {
  test(`retry checks the new file: ${check}`, { timeout }, async (t) => {
    const { bucket, next, path } = await setup(t);
    const file = download(bucket, "file", path, { size: 4 });
    const first = await next();
    first.setHeader("content-length", 2 ** 21);
    first.write(Buffer.alloc(2 ** 20 + 1));
    await until(
      async () => (statSync(path + ".part", { throwIfNoEntry: false })?.size ?? 0) >= 2 ** 20,
    );
    t.mock.timers.tick(5_000);
    const second = await next();
    if (check === "checksum") second.setHeader("x-amz-checksum-crc32", "AAAAAA==-1");
    second.end(check === "length" ? "bad" : "good");
    if (check === "success") {
      await file;
      assert.equal(await readFile(path, "utf8"), "good");
    } else {
      await assert.rejects(file, {
        code: "unavailable",
        message: check === "length" ? /cut short/ : /checksum/,
      });
      assert.ok(!existsSync(path));
    }
  });
}
