import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type Current, restore } from "../../src/bucket-copy.ts";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import { bearer } from "../helpers/access.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { ledgerOf } from "../helpers/copied-folder.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const timeout = 300_000;
const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/** A bucket, and what starts a server, a follower or the adopt command on a folder with its copy there. */
async function place(t: TestContext) {
  const s3 = await throughBucket(t);
  const env = {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  };
  const copy = ["--copy", `${s3.root}/copy`, "--copy-endpoint", s3.endpoint];
  const folder = async () => {
    const dir = await tempDir("copy-server");
    cleanupLast(t, dir);
    return dir;
  };
  const serve = async (dir: string, flags: string[] = [], clock = false) => {
    const server = await serveProcess(t, ["--index", dir, ...copy, ...flags], env, ".", clock);
    const client = new GroveIndexClient({ url: server.url, key: bearer });
    const kill = async () => {
      server.child.kill("SIGKILL");
      await server.closed;
    };
    const stop = async () => {
      server.child.kill("SIGTERM");
      await server.closed;
    };
    /** Resolves once the copy holds everything the server has saved, and the server sends nothing more. */
    const published = () =>
      until(async () => {
        const { copy } = await client.status();
        return copy?.lacking === 0 && !copy.publishing;
      });
    return { ...server, client, kill, stop, published };
  };
  const adopt = async (dir: string) => {
    const child = spawn(
      process.execPath,
      ["src/cli.ts", "adopt", "--index", dir, ...copy, "--json"],
      { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const [code] = await once(child, "close");
    return { code, errors };
  };
  const bucket = copyBucket({
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "AWS_ACCESS_KEY_ID", secretAccessKey: "AWS_SECRET_ACCESS_KEY" },
    env,
  });
  t.after(() => bucket.close());
  const current = async () => {
    const reply = await fetch(`${s3.url}/copy/current`);
    return reply.ok ? ((await reply.json()) as Current) : undefined;
  };
  /** The copy as a restore makes it, in a new folder. */
  const restored = async () => {
    const dir = await folder();
    await restore(bucket, dir, { format: FOLDER_FORMAT_VERSION });
    return dir;
  };
  const swaps = () => s3.puts.filter(({ key, status }) => key === "copy/current" && status === 200);
  return { s3, folder, serve, adopt, current, restored, swaps };
}

const ids = async (client: GroveIndexClient) =>
  (await client.list({ limit: 1000 })).documents.map(({ id }) => id).sort();

const refused = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (error) => error,
  );
  assert.ok(error instanceof GroveIndexError, "the write was refused");
  return error;
};

/** Removes a document and answers once the copy has it: at once, or by a job where a request to the bucket failed. */
const removed = async (client: GroveIndexClient, id: string) => {
  const { job } = await client.remove([id]);
  if (job) await waitForJob(client, job);
};

test("after a lost disk an empty folder takes the copy over by the adopt command, and never by a start", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, adopt, current, s3 } = await place(t);
  const lost = await folder();
  const first = await serve(lost);
  await first.client.put(["a", "b", "c"].map(note));
  await removed(first.client, "b");
  const { job } = await first.client.submit({ documents: note("queued") });
  await waitForJob(first.client, job);
  await first.published();
  await first.kill();
  await rm(lost, { recursive: true });
  const before = await current();

  // A server on an empty disk does not start, and leaves the copy as it is.
  const empty = await folder();
  const requests = s3.puts.length;
  await assert.rejects(serve(empty), /is not its writer/);
  assert.deepEqual(await current(), before);
  assert.deepEqual(
    s3.puts.slice(requests).filter(({ key }) => !key.includes("/probe/")),
    [],
  );
  assert.equal(existsSync(join(empty, "ledger.db")), true, "the folder was opened, not filled");
  await rm(empty, { recursive: true });

  const { code, errors } = await adopt(empty);
  assert.equal(code, 0, errors);
  assert.notEqual((await current())!.mark, before!.mark);
  const second = await serve(empty);
  assert.deepEqual(await ids(second.client), ["a", "c", "queued"]);
  assert.equal((await second.client.find({ words: "lantern" })).hits.length, 3);
  // The numbers go on from the copy's: a stored document saved again is applied.
  await second.client.put({ id: "a", markdown: "a is now about a harbour" });
  assert.equal((await second.client.find({ words: "harbour" })).hits[0]?.id, "a");
  // The job is the lost server's, and the copy knows the ones it had.
  assert.equal((await second.client.job(job)).outcome, "committed");
  await refused(second.client.job("no-such-job"));
  // A folder that holds an index is never replaced by the copy.
  assert.match((await adopt(empty)).errors, /holds an index of its own/);
});

test("with the bucket down a save is answered, and a removal is accepted and done once the copy has it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, restored, s3 } = await place(t);
  const dir = await folder();
  const server = await serve(dir);
  await server.client.put(["a", "b"].map(note));
  await server.published();

  s3.down(true);
  await server.client.put(note("c"));
  const removed = await server.client.remove(["a"]);
  assert.equal(removed.removed, 1);
  assert.ok(removed.job, "accepted, not yet complete");
  assert.deepEqual(await ids(server.client), ["b", "c"]);
  const waiting = await server.client.job(removed.job!);
  assert.equal(waiting.outcome, "running");
  assert.equal(waiting.blocked?.code, "unavailable");
  const status = await server.client.status();
  assert.equal(status.copy?.writer, true);
  assert.equal(status.copy?.lacking, 2);
  assert.ok(status.copy?.error);
  // The server started again while the bucket is down goes on, with what it had saved.
  await server.kill();
  const again = await serve(dir);
  assert.deepEqual(await ids(again.client), ["b", "c"]);
  assert.equal((await again.client.job(removed.job!)).outcome, "running");
  await again.client.put(note("d"));

  s3.down(false);
  // With no other request than the question.
  assert.equal((await waitForJob(again.client, removed.job!)).outcome, "committed");
  await again.published();
  await again.stop();
  assert.deepEqual(await ledgerOf(await restored()), await ledgerOf(dir));
});

test("a server killed in its first publish starts again and completes it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, s3 } = await place(t);
  const dir = await folder();
  // Some of its files are up, and `current` is not.
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  let puts = 0;
  s3.onPut(async (path) => {
    if (path.includes("/probe/") || ++puts < 3) return;
    arrived.resolve();
    await held.promise;
  });
  const server = await serve(dir);
  await server.client.put(["a", "b"].map(note));
  await arrived.promise;
  await server.kill();
  s3.onPut(undefined);
  held.resolve();

  const again = await serve(dir);
  await again.published();
  assert.deepEqual(await ids(again.client), ["a", "b"]);
});

test("a server killed between a save and its publish publishes it at its next start", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, restored, swaps, s3 } = await place(t);
  const dir = await folder();
  const server = await serve(dir);
  await server.client.put(note("a"));
  await server.published();

  // The swap that would carry the next save never ends.
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  s3.onPut(async (path) => {
    if (!path.endsWith("/current")) return;
    arrived.resolve();
    await held.promise;
  });
  await server.client.put(note("b"));
  await arrived.promise;
  await server.kill();
  s3.onPut(undefined);
  s3.down(true);
  held.resolve();
  await sleep(100);
  s3.down(false);

  const landed = swaps().length;
  const again = await serve(dir, [], true);
  assert.deepEqual(await ids(again.client), ["a", "b"]);
  await again.published();
  assert.equal(swaps().length, landed + 1);

  // An idle server sends nothing: no swap, and no other request. It is idle once the deletes
  // that follow its publish have ended.
  await again.copyClock("idle");
  const quiet = s3.requests.length;
  await again.copyClock("looks");
  assert.deepEqual(s3.requests.slice(quiet), []);

  await again.stop();
  const copy = await restored();
  assert.deepEqual(await ledgerOf(copy), await ledgerOf(dir));
});

test("a replaced server takes no more saves and says how many the copy lacks", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, adopt, current, restored } = await place(t);
  const old = await serve(await folder());
  await old.client.put(["a", "b"].map(note));
  await old.published();

  // Another folder takes the copy over while the old server still runs.
  const dir = await folder();
  assert.equal((await adopt(dir)).code, 0);
  const next = await serve(dir);
  await next.client.put(note("c"));
  await next.published();
  const mark = (await current())!.mark;

  // The old one answers from its disk until its publish is refused.
  await old.client.put(note("late"));
  await until(async () => (await old.client.status()).copy?.writer === false);
  for (const write of [
    () => old.client.put(note("later")),
    () => old.client.remove(["a"]),
    () => old.client.submit({ documents: note("job") }),
  ]) {
    const error = await refused(write());
    assert.equal(error.code, "store_locked");
    assert.equal(error.details.lacking, 1);
  }
  assert.deepEqual((await old.client.status()).copy, {
    writer: false,
    lacking: 1,
    publishing: false,
  });
  assert.deepEqual(await ids(old.client), ["a", "b", "late"]);
  await old.stop();

  // Nothing the new one holds is lost or deleted, and the copy is still its own.
  assert.equal((await current())!.mark, mark);
  await next.client.put(note("d"));
  await next.published();
  assert.deepEqual(await ids(next.client), ["a", "b", "c", "d"]);
  await next.stop();
  assert.deepEqual(await ledgerOf(await restored()), await ledgerOf(dir));
});

test("stalled reads recover during server start, restore and a follower update", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, s3, current, restored } = await place(t);
  const dir = await folder();
  const writer = await serve(dir);
  await writer.client.put(note("first"));
  await writer.published();
  const record = (await current())!;
  const manifest = Object.values(record.tables)[0]!;
  const reads = (key: string) =>
    s3.requests.filter((line) => line.split("?")[0] === `GET /copy/${key}`).length;

  const before = reads(manifest);
  const start = s3.stall("GET", manifest, false);
  const follower = await serve(await folder(), ["--follow"]);
  await start.ended;
  assert.equal(reads(manifest) - before, 2);
  assert.deepEqual(await ids(follower.client), ["first"]);

  const whole = reads(manifest);
  const base = reads(record.ledger.base);
  const partial = s3.stall("GET", record.ledger.base);
  assert.deepEqual(await ledgerOf(await restored()), await ledgerOf(dir));
  await partial.ended;
  assert.equal(reads(record.ledger.base) - base, 2);
  assert.equal(reads(manifest) - whole, 1);

  const update = s3.stall("GET", ".lance");
  await writer.client.put(note("second"));
  await writer.published();
  await update.ended;
  await until(async () => (await ids(follower.client)).join() === "first,second");
});

test("two servers on one folder publish in turn, and a follower answers searches from the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, restored } = await place(t);
  const dir = await folder();
  const one = await serve(dir);
  const two = await serve(dir);
  for (let i = 0; i < 4; i++) {
    await one.client.put(note(`one-${i}`));
    await two.client.put(note(`two-${i}`));
  }
  const all = [0, 1, 2, 3].flatMap((i) => [`one-${i}`, `two-${i}`]).sort();
  await one.published();
  await two.published();

  const follower = await serve(await folder(), ["--follow"]);
  assert.deepEqual(await ids(follower.client), all);
  assert.equal((await follower.client.find({ words: "lantern", limit: 20 })).hits.length, 8);
  assert.equal((await refused(follower.client.put(note("x")))).code, "store_locked");
  // It keeps up with the writer, removals included.
  await removed(one.client, "one-0");
  await two.client.put(note("new"));
  await two.published();
  await until(
    async () => (await ids(follower.client)).join() === [...all.slice(1), "new"].sort().join(),
  );
  // Its folder still holds the replaced files, and it does not know of removals: the writer does.
  assert.equal((await follower.client.status()).removal, undefined);
  // A folder that holds an index never follows, in use or not.
  await assert.rejects(serve(dir, ["--follow"]), /store_locked/);
  await one.stop();
  await two.stop();
  await assert.rejects(serve(dir, ["--follow"]), /holds an index of its own/);
  assert.deepEqual(await ledgerOf(await restored()), await ledgerOf(dir));
});

test("a damaged index whose copy trails behind is not replaced by itself, and spoils nothing in the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { folder, serve, adopt, current } = await place(t);
  const dir = await folder();
  const server = await serve(dir);
  await server.client.put(["a", "b"].map(note));
  await server.published();
  const before = (await current())!.tables;
  let output = "";
  server.child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  // The table's versions are gone, folder and all: a save would begin an empty table.
  const table = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  await rm(join(dir, table, "_versions"), { recursive: true });
  const error = await refused(server.client.put(note("c")));
  assert.equal(error.code, "store_corrupt");
  assert.match(error.hint!, /gidx adopt/);
  await until(async () => output.includes('"damaged"'));
  assert.match(output, /"event":"damaged","table":"documents_[^"]+","repair":false/);
  assert.equal((await refused(server.client.put(note("c")))).code, "store_corrupt");
  assert.equal(server.child.exitCode, null);
  assert.deepEqual((await current())!.tables, before);
  await server.stop();

  const again = await folder();
  assert.equal((await adopt(again)).code, 0);
  const next = await serve(again);
  assert.deepEqual(await ids(next.client), ["a", "b"]);
  await next.stop();
});
