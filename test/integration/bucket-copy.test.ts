import assert from "node:assert/strict";
import fs, {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { text } from "node:stream/consumers";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import syncFs, { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { spawn } from "node:child_process";
import {
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  PutObjectCommand,
  type PutObjectCommandInput,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import * as lancedb from "@lancedb/lancedb";
import {
  adopt,
  type Bucket,
  BucketCopy,
  checked,
  claim,
  copyName,
  type Current,
  Replaced,
  restore,
} from "../../src/bucket-copy.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { FOLLOWING } from "../../src/index-format.ts";
import { versionOf } from "../../src/lance-files.ts";
import { lock } from "../../src/ledger-lock.ts";
import { BESIDE, COPIED, Ledger } from "../../src/ledger.ts";
import type { Removal } from "../../src/removal.ts";
import { dropUnused } from "../../src/take-over.ts";
import { noBucket, realBucket, throughBucket } from "../helpers/bucket.ts";
import { copiedFolder, stateOf } from "../helpers/copied-folder.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until as untilTrue } from "../helpers/until.ts";

const format = 1;

type Place = Pick<
  ReturnType<typeof realBucket>,
  "endpoint" | "region" | "bucket" | "credentials" | "prefix"
>;

/** A copy of its own below the test's place, straight to the bucket or through what can hold and cut. */
function bucketOf(t: TestContext, s3: Place) {
  const { endpoint, region, credentials } = s3;
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const prefix = `${s3.prefix}/${randomUUID()}`;
  const target = (key: string) => ({ Bucket: s3.bucket, Key: `${prefix}/${key}` });
  /** Every request sent: the command and the key. */
  const sent: string[] = [];
  const counted = {
    send: (
      command: { constructor: { name: string }; input: { Key?: string } },
      options?: object,
    ) => {
      sent.push(`${command.constructor.name} ${command.input.Key?.slice(prefix.length + 1) ?? ""}`);
      return client.send(command as never, options as never);
    },
  } as unknown as S3Client;
  const keys = async () => {
    const page = await client.send(
      new ListObjectsV2Command({ ...target(""), Prefix: `${prefix}/` }),
    );
    return (page.Contents ?? []).map(({ Key }) => Key!.slice(prefix.length + 1)).sort();
  };
  const unfinished = async () => {
    const page = await client.send(
      new ListMultipartUploadsCommand({ ...target(""), Prefix: `${prefix}/` }),
    );
    return (page.Uploads ?? []).map(({ Key }) => Key!.slice(prefix.length + 1));
  };
  const current = async () =>
    JSON.parse(
      await (await client.send(new GetObjectCommand(target("current")))).Body!.transformToString(),
    ) as Current;
  const swaps = () => sent.filter((line) => line === "PutObjectCommand current").length;
  return { client: counted, target, sent, keys, unfinished, current, swaps };
}

/** A bucket whose client fails the request `stop` picks, as a killed program's request never ends. */
function failing(
  bucket: Bucket,
  stop: (command: string, key: string) => boolean | Promise<boolean>,
) {
  const send = async (
    command: { constructor: { name: string }; input: { Key?: string } },
    options?: object,
  ) => {
    if (await stop(command.constructor.name, command.input.Key ?? "")) throw new Error("killed");
    return bucket.client.send(command as never, options as never);
  };
  return { ...bucket, client: { send } as unknown as S3Client };
}

async function folderWithCopy(
  t: TestContext,
  options: { retryMs?: number } = {},
  s3: Place = realBucket(t),
) {
  const bucket = bucketOf(t, s3);
  const folder = await copiedFolder(t);
  await folder.work();
  const copy = await BucketCopy.open({ ...folder, bucket, format, ...options });
  t.after(() => copy.close());
  const restored = async () => {
    const dir = await tempDir("restored");
    cleanupLast(t, dir);
    return { dir, applied: await restore(bucket, dir, { format }) };
  };
  return { bucket, copy, restored, ...folder };
}

test("a writer shows that it lives once it is open, and in the try after a failed one once that sends a file", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy: before, work, dir, ledger } = await folderWithCopy(t);
  await before.publish();
  await before.close();
  const mark = async () => (await bucket.current()).mark;
  const changes = async (from: string) => untilTrue(async () => (await mark()) !== from, 20_000);
  let passed = 0;
  const go = Promise.withResolvers<void>();
  const slow = failing(bucket, async (command, key) => {
    if (command !== "PutObjectCommand" || !key.includes(".lance/") || !passed++) return false;
    await go.promise;
    return false;
  });
  let failures = 0;
  const copy = await BucketCopy.open({
    dir,
    ledger,
    bucket: slow,
    format,
    retryMs: 1,
    takeOver: {},
    onFailure: () => void failures++,
    afterCut: async () => {
      if (!failures) throw new Error("a passing error");
    },
  });
  t.after(() => copy.close());
  t.after(() => go.resolve());
  const landed = await mark();
  await copy.pulse(async () => true);
  const opened = await mark();
  assert.notEqual(opened, landed);

  await work();
  const published = copy.publish();
  await changes(opened);
  await changes(await mark());
  assert.equal(failures, 1);
  assert.ok(passed > 1);
  go.resolve();
  await published;
});

test("a writer that shows that it lives goes on writing while it deletes from its copy", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy: before, work, dir, ledger } = await folderWithCopy(t);
  await before.publish();
  await before.close();
  // The sign lands, and its reply is held and then lost: until then only its own note tells of it.
  const landed = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  t.after(() => go.resolve());
  let held = false;
  const send = async (command: { input: { Key?: string } }, options?: object) => {
    const answer = await bucket.client.send(command as never, options as never);
    if (held || !(command instanceof PutObjectCommand) || !command.input.Key!.endsWith("/current"))
      return answer;
    held = true;
    landed.resolve();
    await go.promise;
    throw new Error("the reply was lost");
  };
  const client = { send } as unknown as S3Client;
  const failures: unknown[] = [];
  const onFailure = (error: unknown) => void failures.push(error);
  const copy = await BucketCopy.open({
    ...{ dir, ledger, format, onFailure, takeOver: {} },
    bucket: { ...bucket, client },
  });
  t.after(() => copy.close());
  const sign = copy.pulse(async () => true);
  await landed.promise;
  assert.equal((await bucket.current()).mark, ledger.marks().pulse);
  ledger.toDelete(["queue/unnamed"]);
  await copy.deleted();
  go.resolve();
  await sign;
  assert.equal((await bucket.current()).mark, ledger.marks().landed);
  await work();
  await copy.publish();
  assert.deepEqual(failures, []);
});

test("the marks of a change of embedders in a copy are those of its tables", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, ledger } = await folderWithCopy(t);
  const { options } = copy as unknown as { options: { afterCut?: () => Promise<void> } };
  options.afterCut = async () => ledger.fact(`${BESIDE}documents_old`);
  await copy.publish();
  const dir = await tempDir("taken");
  cleanupLast(t, dir);
  await adopt(bucket, dir, { format });
  const own = new Ledger(dir);
  t.after(() => own.close());
  assert.deepEqual(own.facts(BESIDE), ["documents_old"]);
});

test("an erasure recorded while a publish reads the tables is in the ledger of whoever takes the copy", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, ledger } = await folderWithCopy(t);
  const { options } = copy as unknown as { options: { afterCut?: () => Promise<void> } };
  const removal = (id: string): Removal => ({
    id,
    at: 1,
    rewrittenAt: 0,
    vectors: [`${id}-vector`],
    media: [],
    unused: false,
    ids: { notes: [`${id}-document`] },
  });
  const taken = async () => {
    const dir = await tempDir("taken");
    cleanupLast(t, dir);
    await adopt(bucket, dir, { format });
    const own = new Ledger(dir);
    t.after(() => own.close());
    return { dir, own };
  };
  const byId = (all: Removal[]) => all.sort((a, b) => a.id.localeCompare(b.id));
  ledger.erasure("before", removal("before"));
  ledger.erasure("grows", removal("grows"));
  const grown = { ...removal("grows"), vectors: ["one", "two"] };
  options.afterCut = async () => {
    ledger.erasure("grows", grown);
    ledger.erasure("new", removal("new"));
  };
  await copy.publish();
  // Only what the ledger in the copy lacks.
  assert.deepEqual((await bucket.current()).erasures, [grown, removal("new")]);

  // The first taker is killed before it publishes, so the next one finds them too.
  const open = [removal("before"), grown, removal("new")];
  assert.deepEqual(byId((await taken()).own.erasures()), open);
  const { dir, own } = await taken();
  assert.deepEqual(byId(own.erasures()), open);

  // Once a ledger with them is in the copy, the record has none.
  const next = await BucketCopy.open({ dir, ledger: own, bucket, format });
  t.after(() => next.close());
  own.erasure("later", removal("later"));
  await next.publish();
  assert.equal((await bucket.current()).erasures, undefined);
  assert.equal((await taken()).own.erasures().length, 4);
});

test("the next publish drops the erasures that the record carried, and a handover takes them", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, ledger, restored } = await folderWithCopy(t);
  const { options } = copy as unknown as { options: { afterCut?: () => Promise<void> } };
  const removal: Removal = {
    id: "one",
    at: 1,
    rewrittenAt: 0,
    vectors: ["a"],
    media: [],
    unused: false,
  };
  const during = () => {
    options.afterCut = async () => {
      options.afterCut = undefined;
      ledger.erasure("one", removal);
    };
  };
  const open = async (dir: string) => {
    const own = new Ledger(dir);
    t.after(() => own.close());
    return own.erasures();
  };
  during();
  await copy.publish();
  assert.deepEqual((await bucket.current()).erasures, [removal]);
  await copy.publish();
  assert.equal((await bucket.current()).erasures, undefined);
  assert.deepEqual(await open((await restored()).dir), [removal]);

  ledger.erasure("one");
  await copy.publish();
  // Something to publish, with the erasure recorded beside it.
  ledger.next();
  during();
  await copy.publish();
  // A folder that takes over from a ledger it had gets them too.
  const { dir, applied } = await restored();
  const before = new Ledger(dir);
  before.erasure("one");
  before.close();
  const taken = await claim(bucket, applied);
  await restore(bucket, dir, { format, mark: taken!.record.mark, keep: true });
  assert.deepEqual(await open(dir), [removal]);
});

test("a publish cuts the ledger again when an erasure went a step on while it read the tables", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, ledger, restored } = await folderWithCopy(t);
  const { options } = copy as unknown as { options: { afterCut?: () => Promise<void> } };
  const removal: Removal = {
    id: "one",
    at: 1,
    rewrittenAt: 0,
    vectors: ["a"],
    media: [],
    unused: false,
  };
  const steps = [
    () => ledger.erasure("one", { ...removal, rewrittenAt: 2, vectors: [] }),
    () => ledger.erasure("one"),
  ];
  let cuts = 0;
  options.afterCut = async () => {
    cuts++;
    // It is recorded and rewritten between one cut and the next, then done between two more.
    ledger.erasure("one", removal);
    steps.shift()?.();
    if (!steps.length) options.afterCut = async () => void cuts++;
  };
  const before = bucket.swaps();
  await copy.publish();
  assert.deepEqual([cuts, bucket.swaps() - before], [3, 1]);
  assert.equal((await bucket.current()).erasures, undefined);
  const own = new Ledger((await restored()).dir);
  t.after(() => own.close());
  assert.deepEqual(own.erasures(), []);
});

test("a folder is published and restored, and an idle folder sends nothing", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, work, ledger } = await folderWithCopy(t);
  await copy.publish();
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
  assert.deepEqual(Object.keys(ledger.marks()).sort(), ["index", "landed", "queue"]);
  assert.deepEqual(ledger.outbox(), []);
  assert.equal(existsSync(join(dir, "publishing")), false);

  const before = bucket.sent.length;
  await copy.publish();
  assert.equal(bucket.sent.length, before);

  // The next publish carries a change file for each ledger transaction of the save, and what its
  // swap left unnamed is deleted after it has answered. A program started since knows the queue
  // files the copy holds.
  const first = await bucket.current();
  await work();
  const next = await BucketCopy.open({ dir, ledger, bucket, format });
  t.after(() => next.close());
  await next.publish();
  await next.deleted();
  const second = await bucket.current();
  assert.deepEqual(second.ledger, {
    ...first.ledger,
    changes: 2,
    grown: second.ledger.grown,
    chain: second.ledger.chain,
    through: 2,
  });
  assert.ok(second.ledger.grown > 0 && second.ledger.chain.length === 64);
  assert.notEqual(second.mark, first.mark);
  const keys = await bucket.keys();
  assert.ok(!keys.includes(first.tables.documents!) && keys.includes(second.tables.documents!));
  assert.ok(keys.includes("queue/request-2") && !keys.includes("queue/request-1"));
  assert.deepEqual(ledger.deletes(), []);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
  // Calls made together share one swap.
  await work();
  const count = bucket.swaps();
  await Promise.all([copy.publish(), copy.publish(), copy.publish()]);
  assert.equal(bucket.swaps(), count + 1);
});

test("a bucket that ignores a write's condition is refused at start", {
  skip: noBucket,
}, async (t) => {
  const real = bucketOf(t, realBucket(t));
  const send = (command: { input: PutObjectCommandInput }, options?: object) => {
    // R2 takes conditions, so they are left out on the way to it.
    delete command.input.IfNoneMatch;
    delete command.input.IfMatch;
    return real.client.send(command as never, options as never);
  };
  const bucket = { ...real, client: { send } as unknown as S3Client };
  const folder = await copiedFolder(t);
  await assert.rejects(BucketCopy.open({ ...folder, bucket, format }), {
    code: "store_settings_invalid",
  });
  assert.deepEqual(await bucket.keys(), []);
});

test("a program killed at any upload of a publish leaves a copy the next one completes", {
  skip: noBucket,
}, async (t) => {
  const s3 = realBucket(t);
  const made = await copiedFolder(t);
  await made.work();
  made.close();
  const expected = await stateOf(made.dir);
  /** Kills a publish at this upload, and answers whether it had as many. */
  const killedAt = async (kill: number) => {
    const [dir, to] = [await tempDir("killed"), await tempDir("killed-restored")];
    await cp(made.dir, dir, { recursive: true });
    const bucket = bucketOf(t, s3);
    const ledger = new Ledger(dir);
    // The start's check makes three uploads of its own.
    let uploads = -3;
    let first: BucketCopy | undefined;
    const dying = failing(bucket, (command) => {
      if (!/^(Put|Complete)/.test(command) || ++uploads !== kill) return false;
      void first?.close();
      return true;
    });
    first = await BucketCopy.open({ dir, ledger, bucket: dying, format });
    const killed = await first.publish().then(
      () => false,
      () => true,
    );
    // The last kill is at the swap itself: the mark is written and `current` was never sent.
    if (killed) assert.deepEqual(Object.keys(ledger.marks()).sort(), ["index", "queue", "sending"]);
    const second = await BucketCopy.open({ dir, ledger, bucket, format });
    await second.publish();
    await restore(bucket, to, { format });
    assert.deepEqual(await stateOf(to), expected, `killed at upload ${kill}`);
    ledger.close();
    await cleanup(dir, to);
    return killed;
  };
  // Five at a time, each on a folder and a copy of its own.
  for (let kill = 1, killed = true; killed; kill += 5)
    killed = (await Promise.all([0, 1, 2, 3, 4].map((n) => killedAt(kill + n)))).every(Boolean);
});

/** Answers true once `done` holds. */
async function until(done: () => boolean): Promise<true> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
  return true;
}

test("a publish that failed is followed by another commit, and both arrive", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  await work();
  const dying = failing(
    bucket,
    (command, key) => command === "PutObjectCommand" && /base\.1$/.test(key),
  );
  const failed = await BucketCopy.open({ dir, ledger, bucket: dying, format, retryMs: 3_600_000 });
  const lost = failed.publish();
  await until(() => !!failed.failure);
  void failed.close();
  await assert.rejects(lost, { code: "unavailable" });
  await work();
  await copy.publish();
  assert.equal((await bucket.current()).ledger.changes, 4);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a program killed after its swap landed finds its own mark in `current`", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  await work();
  // The swap reaches the bucket, and the program dies before it sees the reply.
  let dying: BucketCopy | undefined;
  const client = {
    send: async (
      command: { constructor: { name: string }; input: { Key?: string } },
      options?: object,
    ) => {
      const reply = await bucket.client.send(command as never, options as never);
      if (
        command.constructor.name !== "PutObjectCommand" ||
        !command.input.Key?.endsWith("/current")
      )
        return reply;
      void dying?.close();
      throw new Error("killed");
    },
  } as unknown as S3Client;
  dying = await BucketCopy.open({ dir, ledger, bucket: { ...bucket, client }, format });
  await assert.rejects(dying.publish());
  const marks = ledger.marks();
  assert.equal((await bucket.current()).mark, marks.sending);
  assert.equal(ledger.outbox().length, 2);

  const next = await BucketCopy.open({ dir, ledger, bucket, format });
  const swaps = bucket.swaps();
  await next.publish();
  assert.equal(bucket.swaps(), swaps);
  assert.deepEqual([ledger.marks().landed, ledger.marks().sending], [marks.sending, undefined]);
  assert.deepEqual(ledger.outbox(), []);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a swap is settled by reading `current`, and tried again until it lands", {
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const { bucket, copy, restored, dir, work } = await folderWithCopy(t, { retryMs: 10 }, s3);
  const statuses = () =>
    s3.puts.filter(({ key }) => key.endsWith("/current")).map(({ status }) => status);
  await copy.publish();
  // A lost reply: the swap landed, so the same swap sent again is refused, and the read shows it.
  await work();
  s3.drop("PUT", "/current", "after");
  await copy.publish();
  assert.deepEqual(statuses(), [200, 412]);

  // A lost reply and a swap that lands only after `current` was read: the old record proves
  // nothing, so nothing is answered before the swap was sent again and the read shows it.
  await work();
  s3.late("/current");
  let answered = false;
  const reads = () => s3.requests.filter((line) => /^GET .*\/current/.test(line)).length;
  const read = reads();
  const published = copy.publish().then(() => (answered = true));
  await until(() => reads() > read);
  assert.equal(answered, false);
  await published;
  assert.deepEqual(statuses(), [200, 412, 412]);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));

  // A swap that cannot be sent is tried again on a timer, with no further call, and one at a time.
  await work();
  const before = s3.requests.length;
  s3.drop("PUT", "/current", "before", 3);
  s3.drop("GET", "/current", "before", 3);
  await copy.publish();
  assert.equal(s3.drops(), 0);
  assert.equal((await bucket.current()).ledger.changes, 6);
  const sent = s3.requests
    .slice(before)
    .filter((line) => line.startsWith("PUT") && line.includes("/current"));
  assert.ok(sent.length >= 2);
});

test("of two servers that start at once one becomes the writer, and the late one deletes nothing", {
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t, {}, s3);
  await copy.publish();
  const [a, b] = [await tempDir("adopt-a"), await tempDir("adopt-b")];
  cleanupLast(t, a, b);
  s3.collide((key) => key.endsWith("/current"));
  const [first, second] = await Promise.all([
    adopt(bucket, a, { format }),
    adopt(bucket, b, { format }),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  const won = first ? a : b;
  assert.deepEqual(await stateOf(won), await stateOf(dir));
  assert.equal((await readdir(first ? b : a)).includes("ledger.db"), false);

  // The server that was replaced goes on: its uploads replace nothing, its swap is refused, and
  // neither its publish nor its tidy deletes a file.
  await work();
  const held = await bucket.keys();
  await assert.rejects(copy.publish(), Replaced);
  assert.equal(await copy.tidy(), false);
  const late = (await bucket.keys()).filter((key) => !held.includes(key));
  assert.ok(late.length > 1);
  assert.deepEqual(
    (await bucket.keys()).filter((key) => held.includes(key)),
    held,
  );
  assert.deepEqual(Object.keys(ledger.marks()).sort(), ["index", "landed", "queue", "sending"]);

  // The new writer cuts its own base, and its tidy deletes what the late one left.
  const adopted = new Ledger(won);
  t.after(() => adopted.close());
  const writer = await BucketCopy.open({ dir: won, ledger: adopted, bucket, format });
  adopted.queue({ job: "after", collection: "notes", documents: [{ id: "x", kind: "remove" }] });
  const before = await bucket.current();
  await writer.publish();
  const after = await bucket.current();
  assert.equal(before.ledger.through, undefined);
  assert.notEqual(after.ledger.base, before.ledger.base);
  assert.equal(after.ledger.changes, 0);
  assert.equal(await writer.tidy(), true);
  assert.deepEqual(
    (await bucket.keys()).filter((key) => late.includes(key)),
    [],
  );
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(won));
});

test("a planned handover from a record that is behind is refused, and lands after catching up", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, work } = await folderWithCopy(t);
  await copy.publish();
  const follower = await restored();
  await work();
  await copy.publish();
  assert.equal(await claim(bucket, follower.applied), undefined);
  // A folder that a program has open is not restored.
  const open = new Ledger(follower.dir);
  await assert.rejects(restore(bucket, follower.dir, { format }), { code: "store_locked" });
  open.close();
  const applied = await restore(bucket, follower.dir, { format });
  const taken = await claim(bucket, applied);
  await restore(bucket, follower.dir, { format, mark: taken!.record.mark, keep: true });
  assert.deepEqual(await stateOf(follower.dir), await stateOf(dir));
  const ledger = new Ledger(follower.dir);
  t.after(() => ledger.close());
  const { mark: landed, index } = taken!.record;
  const queue = '["queue/request-2"]';
  assert.deepEqual(ledger.marks(), { landed, taken: landed, index, queue });
  await work();
  await assert.rejects(copy.publish(), Replaced);
});

test("a restore that was killed half way is done again, and one whose file is gone goes on", {
  skip: noBucket,
}, async (t) => {
  const place = realBucket(t);
  const { bucket, copy, dir, ledger, table, work } = await folderWithCopy(t, {}, place);
  await copy.publish();
  const to = await tempDir("half");
  cleanupLast(t, to);
  let downloads = 0;
  const dying = failing(bucket, (command) => command === "GetObjectCommand" && ++downloads === 18);
  await assert.rejects(restore(dying, to, { format }), /killed/);
  assert.equal((await readdir(to)).includes("ledger.db"), false);
  assert.equal(await dropUnused(to), true, "a server may follow the copy there");
  // Once it has answered, none of its downloads goes on.
  const left = await readdir(to, { recursive: true });
  assert.ok(left.length > 5);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(await readdir(to, { recursive: true }), left);

  // A download that is stopped because another failed ends quietly: here the start of a file
  // arrives and nothing more.
  const s3 = await throughBucket(t, place);
  s3.stall("GET", "");
  const stalled = bucketOf(t, s3).client;
  let started = 0;
  const cut = {
    send: async (
      command: { constructor: { name: string }; input: { Key?: string } },
      options?: object,
    ) => {
      if (command.constructor.name !== "GetObjectCommand" || !command.input.Key?.includes("/data/"))
        return bucket.client.send(command as never, options as never);
      if (++started === 1) return stalled.send(command as never, options as never);
      await new Promise((resolve) => setTimeout(resolve, 200));
      throw new Error("killed");
    },
  } as unknown as S3Client;
  const other = await tempDir("cut");
  cleanupLast(t, other);
  await assert.rejects(restore({ ...bucket, client: cut }, other, { format }), /killed/);
  await new Promise((resolve) => setTimeout(resolve, 100));

  // The next one keeps the files that are there, and removes what a killed publish left.
  mkdirSync(join(to, "publishing/old"), { recursive: true });
  const gets = () => bucket.sent.filter((line) => line.startsWith("GetObject")).length;
  const before = gets();
  await restore(bucket, to, { format });
  const again = gets() - before;
  assert.equal(existsSync(join(to, "publishing")), false);
  assert.equal(existsSync(join(to, FOLLOWING)), false);
  assert.deepEqual(await stateOf(to), await stateOf(dir));
  const parts = async (folder: string) =>
    (await readdir(folder, { recursive: true })).filter((name) => name.endsWith(".part"));
  assert.deepEqual(await parts(to), []);

  // While another restore downloads, the writer publishes with a new ledger base and deletes
  // what the swap left unnamed: a file the restore still wants is gone, so it reads `current`
  // again and goes on from there, and nothing of the older record stays beside what is named.
  const racing = await tempDir("racing");
  cleanupLast(t, racing);
  let published = false;
  const raced = failing(bucket, async (command, key) => {
    if (command !== "GetObjectCommand" || published || !key.endsWith(".base")) return false;
    published = true;
    await work();
    await table.optimize({ cleanupOlderThan: new Date() });
    ledger.erase("notes", ["n1"]);
    await copy.publish();
    await copy.deleted();
    return false;
  });
  const first = (await bucket.current()).mark;
  const whole = gets();
  const applied = await restore(raced, racing, { format });
  assert.ok(again < gets() - whole);
  assert.notEqual(applied.record.mark, first);
  assert.deepEqual(await stateOf(racing), await stateOf(dir));
  assert.deepEqual(await parts(racing), []);
  assert.equal((await readdir(join(racing, "documents.lance", "_versions"))).length, 1);
});

test("a commit during a publish is not counted as published before the swap that holds it", {
  skip: noBucket,
}, async (t) => {
  const bucket = bucketOf(t, realBucket(t));
  const { dir, ledger, table, work } = await copiedFolder(t);
  await work();
  // The ledger's changes are taken before the table's version is chosen. A save that commits in
  // between is then in the published table and not in the published ledger, where it is done
  // again; the other order would count its changes, a removal among them, one swap early.
  const copy = await BucketCopy.open({ dir, ledger, bucket, format });
  t.after(() => copy.close());
  // The publish lists the folder for its tables once the ledger's part is taken.
  const list = fs.readdir;
  t.mock.method(fs, "readdir", async (...args: Parameters<typeof list>) => {
    if (args[0] === dir && t.mock.restoreAll() === undefined) {
      syncBuiltinESMExports();
      await table.delete("id = 'd700'");
      const documents = [{ id: "d700", kind: "remove" as const }];
      ledger.queue({ job: "between", collection: "notes", documents });
    }
    return list(...args);
  });
  syncBuiltinESMExports();
  await copy.publish();
  assert.equal((await bucket.current()).ledger.through, 0);
  assert.deepEqual(
    ledger.outbox().map(({ n }) => n),
    [1],
  );
  const to = await tempDir("between");
  cleanupLast(t, to);
  await restore(bucket, to, { format });
  const [held, source] = [await stateOf(to), await stateOf(dir)];
  assert.deepEqual(held.answers, source.answers);
  assert.notDeepEqual(held.ledger, source.ledger);
  await copy.publish();
  assert.deepEqual(ledger.outbox(), []);
  await restore(bucket, to, { format });
  assert.deepEqual(await stateOf(to), source);
});

test("a wait for the publish lock is no failure, which would end the sign of life, and a bucket that is away is", async (t) => {
  const { dir, ledger } = await copiedFolder(t);
  const away = async () => {
    throw new Error("away");
  };
  const client = { send: away } as unknown as S3Client;
  const bucket = { client, target: (Key: string) => ({ Bucket: "b", Key }) };
  const Copy = BucketCopy as unknown as new (options: object) => BucketCopy;
  const copy = new Copy({ dir, ledger, bucket, format, takeOver: {} });
  const held = await lock(dir, "publish");
  const publishing = copy.publish().catch(() => {});
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + 120_000);
  await sleep(500);
  assert.equal(copy.failure, undefined);
  held.release();
  await untilTrue(async () => copy.failure !== undefined);
  await copy.close();
  await publishing;
});

test("tidy leaves the probe of a server that is starting, and deletes one that was left", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, dir, ledger } = await folderWithCopy(t);
  await copy.publish();
  let probed = 0;
  const starting = failing(bucket, async (command, key) => {
    // The running server tidies between the probe's first write and its second.
    if (command === "PutObjectCommand" && key.includes("/probe/") && ++probed === 2)
      assert.equal(await copy.tidy(), true);
    return false;
  });
  const second = await BucketCopy.open({ dir, ledger, bucket: starting, format });
  t.after(() => second.close());
  assert.equal(probed, 3);

  // One that a killed server left two hours ago.
  await bucket.client.send(new PutObjectCommand({ ...bucket.target("probe/left"), Body: "1" }));
  const later = {
    send: async (command: object, options?: object) => {
      const sent = await bucket.client.send(command as never, options as never);
      for (const object of (sent as ListObjectsV2CommandOutput).Contents ?? [])
        object.LastModified = new Date(Date.now() - 2 * 3_600_000);
      return sent;
    },
  } as unknown as S3Client;
  const third = await BucketCopy.open({
    dir,
    ledger,
    bucket: { ...bucket, client: later },
    format,
  });
  t.after(() => third.close());
  assert.equal(await third.tidy(), true);
  assert.ok(!(await bucket.keys()).includes("probe/left"));
});

test("tidy does not delete a part that is sent ahead again while it runs", {
  skip: noBucket,
}, async (t) => {
  const { bucket, dir, ledger, copy: first } = await folderWithCopy(t);
  await first.publish();
  const name = createHash("sha256").update("a part").digest("hex");
  const key = `queue/${name}.${"0".repeat(16)}.${ledger.home()}`;
  const from = join(dir, "parts", "c", name);
  mkdirSync(join(dir, "parts", "c"), { recursive: true });
  let again: Promise<void> | undefined;
  const gated = failing(bucket, async (command, at) => {
    // The same part is sent again when tidy has worked out its deletes and is at this one.
    if (command === "DeleteObjectCommand" && at.endsWith(key) && !again) {
      writeFileSync(from, "a part");
      again = copy.ahead.send([{ key, from }]);
      await Promise.race([again, new Promise((resolve) => setTimeout(resolve, 300))]);
    }
    return false;
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: gated, format });
  t.after(() => copy.close());
  // A part whose job never came, and whose bytes are no longer kept here.
  writeFileSync(from, "a part");
  await copy.ahead.send([{ key, from }]);
  rmSync(from);
  assert.equal(copy.ahead.orphans(), true);
  assert.equal(await copy.tidy(), true);
  await again;
  assert.equal(ledger.ahead().get(key), true);
  assert.ok((await bucket.keys()).includes(key));
});

test("tidy leaves the upload of a part that is being sent ahead", {
  skip: noBucket,
}, async (t) => {
  const { bucket, dir, ledger, copy: first } = await folderWithCopy(t);
  await first.publish();
  const name = createHash("sha256").update("a large part").digest("hex");
  const key = `queue/${name}.${"0".repeat(16)}.${ledger.home()}`;
  const from = join(dir, "large-part");
  await writeFile(from, "a large part");
  // Large enough to go up in parts of its own.
  await truncate(from, 70 * 2 ** 20);
  const began = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  t.after(() => go.resolve());
  const gated = failing(bucket, async (command) => {
    if (command !== "UploadPartCommand") return false;
    began.resolve();
    await go.promise;
    return false;
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: gated, format });
  t.after(() => copy.close());
  const sent = copy.ahead.send([{ key, from }]);
  await began.promise;
  assert.equal(await first.tidy(), true);
  assert.equal((await bucket.unfinished()).length, 1);
  go.resolve();
  await sent;
  assert.ok((await bucket.keys()).includes(key));
});

test("publishes land while tidy lists the bucket and while it deletes, and lose no file to it", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy: first, dir, ledger, work, restored } = await folderWithCopy(t);
  await first.publish();
  await first.deleted();
  const stray = "documents.lance/data/stray.lance";
  await bucket.client.send(new PutObjectCommand({ ...bucket.target(stray), Body: "x" }));
  // What a server that was killed in a large upload leaves.
  await bucket.client.send(new CreateMultipartUploadCommand(bucket.target(stray)));
  let landed = 0;
  const publishing = async () => {
    await work();
    await copy.publish();
    landed++;
  };
  const during = new Set<string>();
  const gated = failing(bucket, async (command, key) => {
    const beside = command.startsWith("List") || command === "AbortMultipartUploadCommand";
    if (!beside && !(command === "DeleteObjectCommand" && key.endsWith(stray))) return false;
    if (during.has(command)) return false;
    during.add(command);
    await publishing();
    return false;
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: gated, format });
  t.after(() => copy.close());
  assert.equal(await copy.tidy(), true);
  assert.deepEqual([...during].sort(), [
    "AbortMultipartUploadCommand",
    "DeleteObjectCommand",
    "ListMultipartUploadsCommand",
    "ListObjectsV2Command",
  ]);
  assert.equal(landed, 4);
  assert.deepEqual(await bucket.unfinished(), []);
  await copy.deleted();
  assert.equal((await bucket.keys()).includes(stray), false);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("tidy deletes strays and unfinished uploads, and nothing when `current` is not its own", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  // A file too large for one request goes up in parts.
  await truncate(join(dir, "queue/request-1"), 70 * 2 ** 20);
  await copy.publish();
  assert.deepEqual(await bucket.unfinished(), []);
  const stray = (key: string) =>
    bucket.client.send(new PutObjectCommand({ ...bucket.target(key), Body: "x" }));
  await stray("documents.lance/data/stray.lance");
  await stray("ledger/stray.base.1");
  await bucket.client.send(
    new CreateMultipartUploadCommand(bucket.target("documents.lance/data/part.lance")),
  );
  const named = (await bucket.keys()).filter((key) => !key.includes("stray"));

  // With a swap in doubt, an upload may be running: nothing is deleted.
  ledger.mark("sending", "in doubt");
  assert.equal(await copy.tidy(), false);
  ledger.mark("sending", undefined);
  assert.equal((await bucket.keys()).length, named.length + 2);
  assert.equal(await copy.tidy(), true);
  assert.deepEqual(await bucket.keys(), named);
  assert.deepEqual(await bucket.unfinished(), []);
  const { dir: whole } = await restored();
  assert.equal((await stat(join(whole, "queue/request-1"))).size, 70 * 2 ** 20);
  assert.deepEqual(await stateOf(whole), await stateOf(dir));

  // For a file sent in parts the bucket has the checksum of its parts' checksums, which the
  // client does not check: a restore does, and refuses a download that does not match.
  const four = (value: number) => Buffer.from(new Uint32Array([value]).buffer).reverse();
  const checksum = (start: string) => {
    const parts = [Buffer.alloc(64 * 2 ** 20), Buffer.alloc(6 * 2 ** 20)];
    parts[0]!.write(start);
    return `${four(crc32(Buffer.concat(parts.map((part) => four(crc32(part)))))).toString("base64")}-2`;
  };
  const having = (ChecksumCRC32: string) => ({
    ...bucket,
    client: {
      send: async (command: { input: { Key?: string } }, options?: object) => {
        const sent = await bucket.client.send(command as never, options as never);
        return command.input.Key?.endsWith("queue/request-1") ? { ...sent, ChecksumCRC32 } : sent;
      },
    } as unknown as S3Client,
  });
  const checked = await tempDir("checked");
  cleanupLast(t, checked);
  await assert.rejects(
    restore(having(checksum("other documents")), checked, { format }),
    /checksum/,
  );
  await restore(having(checksum("the documents of request 1")), checked, { format });

  // `current` deleted: it is not this folder's, so nothing is deleted and nothing is published.
  await stray("documents.lance/data/stray.lance");
  await bucket.client.send(new DeleteObjectCommand(bucket.target("current")));
  assert.equal(await copy.tidy(), false);
  assert.deepEqual(
    await bucket.keys(),
    [...named, "documents.lance/data/stray.lance"].sort().filter((key) => key !== "current"),
  );
  await work();
  await assert.rejects(copy.publish(), Replaced);
});

test("the ledger goes up as a base and change files, with a new base at each of its causes", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  const bases = [(await bucket.current()).ledger.base];
  const next = async () => {
    await copy.publish();
    const { ledger: now } = await bucket.current();
    if (now.base !== bases.at(-1)) bases.push(now.base);
    return now;
  };
  // Change files follow a base until they have grown as large as it.
  await work();
  assert.equal((await next()).changes, 2);
  for (let i = 0; i < 200; i++)
    ledger.queue({
      job: `large-${i}`,
      collection: "notes",
      documents: [{ id: `l${i}`, kind: "put", fields: { title: "x".repeat(400) } }],
    });
  assert.deepEqual([(await next()).changes, bases.length], [0, 2]);
  // An erased removal, which a change file could still name.
  ledger.erase("notes", ["n1"]);
  assert.deepEqual([(await next()).changes, bases.length], [0, 3]);
  assert.equal(ledger.marks().base, undefined);
  // A layout of the copied tables that is not the one the base was cut with.
  const record = await bucket.current();
  record.ledger.layout = "another";
  await bucket.client.send(
    new PutObjectCommand({ ...bucket.target("current"), Body: JSON.stringify(record) }),
  );
  const again = await BucketCopy.open({ dir, ledger, bucket, format });
  await work();
  await again.publish();
  await again.deleted();
  assert.notEqual((await bucket.current()).ledger.base, bases.at(-1));
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
  assert.equal((await bucket.keys()).filter((key) => key.startsWith("ledger/")).length, 1);

  // A base holds the copied tables only, and no freed page.
  const now = (await bucket.current()).ledger;
  const scratch = await tempDir("base");
  cleanupLast(t, scratch);
  const body = (await bucket.client.send(new GetObjectCommand(bucket.target(now.base)))).Body!;
  await writeFile(join(scratch, "base.db"), await body.transformToByteArray());
  const base = new DatabaseSync(join(scratch, "base.db"), { readOnly: true });
  const tables = base
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all();
  assert.deepEqual(
    tables.map(({ name }) => name),
    Object.keys(COPIED).sort(),
  );
  assert.equal(base.prepare("PRAGMA freelist_count").get()?.freelist_count, 0);
  base.close();

  // A restore stops when the change files are not the published ones in their order, when the
  // ledger's tables are not this version's, and when a change does not fit the base.
  await work();
  await again.publish();
  await work();
  await again.publish();
  const fits = await bucket.current();
  assert.equal(fits.ledger.changes, 4);
  const put = (key: string, Body: string | Uint8Array) =>
    bucket.client.send(new PutObjectCommand({ ...bucket.target(key), Body }));
  const get = async (key: string) =>
    (
      await bucket.client.send(new GetObjectCommand(bucket.target(key)))
    ).Body!.transformToByteArray();
  const to = join(scratch, "to");
  const stops = (why: RegExp) =>
    assert.rejects(restore(bucket, to, { format }), { code: "store_corrupt", message: why });
  const { base: name } = fits.ledger;
  const [whole, one, two] = [await get(name), await get(`${name}.1`), await get(`${name}.2`)];
  await put(`${name}.1`, two);
  await put(`${name}.2`, one);
  await stops(/in their order/);
  await put(`${name}.1`, one);
  await put("current", JSON.stringify({ ...fits, ledger: { ...fits.ledger, changes: 1 } }));
  await stops(/in their order/);
  await put("current", JSON.stringify({ ...fits, ledger: { ...fits.ledger, layout: "another" } }));
  // Refused as a copy that this version does not read, before anything is taken over.
  const unread = { code: "index_format_unsupported" };
  await assert.rejects(adopt(bucket, to, { format }), unread);
  assert.equal((await bucket.current()).mark, fits.mark);

  const baseWith = async (change: (db: DatabaseSync) => void) => {
    await writeFile(join(scratch, "changed.db"), whole);
    const db = new DatabaseSync(join(scratch, "changed.db"));
    change(db);
    db.close();
    const bytes = await readFile(join(scratch, "changed.db"));
    await put(name, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ledger = { ...fits.ledger, size: bytes.length, hash };
    await put("current", JSON.stringify({ ...fits, ledger }));
    return ledger;
  };
  await put(`${name}.2`, two);
  // A base that is not the published one, byte for byte.
  const other = await baseWith((db) =>
    db.exec("INSERT OR REPLACE INTO counter VALUES ('other', 1)"),
  );
  await put("current", JSON.stringify({ ...fits, ledger: { ...other, hash: fits.ledger.hash } }));
  await stops(/its base is not/);
  await baseWith((db) => db.exec("ALTER TABLE documents ADD COLUMN extra TEXT"));
  await stops(/tables/);
  await baseWith((db) => db.exec("DELETE FROM documents; DELETE FROM jobs"));
  await stops(/does not fit its base/);
  // A copy this version cannot restore leaves the folder's own ledger where it is.
  new Ledger(to).close();
  await assert.rejects(restore(bucket, to, { format: 2 }), { code: "index_format_unsupported" });
  assert.equal(existsSync(join(to, "ledger.db")), true);
});

test("a record is taken as it was read, once it has the shape of one and names files as a copy does", () => {
  const unfit = () => new GroveIndexError("store_settings_invalid", "not a record");
  // As 1.0.0-rc.1 writes it.
  const base = "ledger/0b1c-4d.base";
  const ledger = { base, size: 9, hash: "h", grown: 5, changes: 2, layout: "l", chain: "c" };
  const none = { count: 0, ids: [] };
  const record = {
    format: 5,
    mark: "m",
    index: "i",
    needs: ["take-over"],
    writer: "http://a",
    tables: { index_format: "index_format.lance/_versions/18446744073709551606.manifest.0b1c-4d" },
    ledger: { ...ledger, through: 7 },
    erasures: [{ id: "e", at: 1, rewrittenAt: 0, vectors: [], media: [], unused: false }],
    restored: { id: "r", snapshot: "s", at: "t", notInIt: none, removedAgain: 0, cancelled: none },
    later: "kept",
  };
  assert.equal(checked(record, unfit), record);
  for (const other of [
    ...[null, [], "text", {}, { ...record, tables: { a: 1 } }, { ...record, ledger: undefined }],
    { ...record, ledger: { ...ledger, changes: 6 } },
    { ...record, erasures: [null] },
  ])
    assert.throws(() => checked(other, unfit), /not a record/);
  // What another format has in place of these is for the versions that read it.
  assert.throws(() => checked({ format: 99 }, unfit), { code: "index_format_unsupported" });

  const at = (table: string, key: string) => ({ ...record, tables: { [table]: key } });
  const version = "_versions/1.manifest.a";
  for (const other of [
    at("a", `b.lance/${version}`),
    at("..", `...lance/${version}`),
    at("../a", `../a.lance/${version}`),
    at("a", `a.lance/_versions/../../1.manifest.a`),
    at("a", "a.lance/data/1.manifest.a"),
    ...["ledger/../out", "/out", "queue/a", "ledger/"].map((name) => ({
      ...record,
      ledger: { ...ledger, base: name },
    })),
  ])
    assert.throws(() => checked(other, unfit), {
      code: "store_corrupt",
      message: "The copy in the bucket names a file by a name that no copy gives.",
    });
  for (const name of ["queue/0b1c", "ledger/0b1c.base.3", "a.lance/_indices/0b1c/index.idx"])
    assert.equal(copyName(name), name);
  for (const name of ["ledger.db", "queue/../a", "a.lance/../b", "probe", "../queue/a"])
    assert.throws(() => copyName(name), { code: "store_corrupt" });
});

test("a restore of a copy that names files by other names stops before it writes one", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy } = await folderWithCopy(t);
  await copy.publish();
  const record = await bucket.current();
  const put = (key: string, Body: string | Uint8Array) =>
    bucket.client.send(new PutObjectCommand({ ...bucket.target(key), Body }));
  const get = async (key: string) => {
    const { Body } = await bucket.client.send(new GetObjectCommand(bucket.target(key)));
    return Buffer.from(await Body!.transformToByteArray());
  };
  const root = await tempDir("other-names");
  cleanupLast(t, root);
  const to = join(root, "index");
  mkdirSync(to);
  new Ledger(to).close();
  const refused = { code: "store_corrupt", message: /names a file by a name that no copy gives/ };

  // A data file of a table, at a name as long as its own.
  const key = record.tables.documents!;
  const whole = await get(key);
  const name = /[01]{24}\w+\.lance/.exec(whole.toString("latin1"))![0];
  const other = "../../../out/".padEnd(name.length, "x");
  await put(key, Buffer.from(whole.toString("latin1").replaceAll(name, other), "latin1"));
  const before = await readdir(to);
  await assert.rejects(restore(bucket, to, { format }), refused);
  assert.deepEqual([await readdir(root), await readdir(to)], [["index"], before]);
  await put(key, whole);

  // A queue file that the ledger names. The tables' files come beside the ledger.
  await writeFile(join(root, "base.db"), await get(record.ledger.base));
  const db = new DatabaseSync(join(root, "base.db"));
  db.exec("UPDATE documents SET file = 'queue/../../out' WHERE state = 'waiting'");
  db.close();
  const base = await readFile(join(root, "base.db"));
  const hash = createHash("sha256").update(base).digest("hex");
  await put(record.ledger.base, base);
  await put(
    "current",
    JSON.stringify({ ...record, ledger: { ...record.ledger, size: base.length, hash } }),
  );
  await assert.rejects(restore(bucket, to, { format }), refused);
  assert.deepEqual((await readdir(root)).sort(), ["base.db", "index"]);
  assert.equal(existsSync(join(to, "ledger.db")), false);
});

test("a publish sends hard links, so a file deleted meanwhile still arrives", {
  skip: noBucket,
}, async (t) => {
  const { bucket, restored, dir, ledger } = await folderWithCopy(t);
  // What a killed publish left is removed at the start, and what a publish linked at its end.
  mkdirSync(join(dir, "publishing/old"), { recursive: true });
  writeFileSync(join(dir, "publishing/old/file"), "left");
  let first = true;
  const racing = failing(bucket, (command, key) => {
    if (command === "PutObjectCommand" && !key.includes("/probe/") && first) {
      first = false;
      assert.equal(existsSync(join(dir, "publishing/old")), false);
      rmSync(join(dir, "queue/request-1"));
    }
    return false;
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: racing, format });
  t.after(() => copy.close());
  assert.equal(existsSync(join(dir, "publishing")), false);
  await copy.publish();
  assert.deepEqual([first, existsSync(join(dir, "publishing"))], [false, false]);
  const text = await readFile(join((await restored()).dir, "queue/request-1"), "utf8");
  assert.equal(text, "the documents of request 1");

  // A folder that makes no hard links is refused at the start.
  t.mock.method(syncFs, "linkSync", () => {
    throw Object.assign(new Error("no links"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  await assert.rejects(BucketCopy.open({ dir, ledger, bucket, format }), {
    code: "store_settings_invalid",
  });
  t.mock.restoreAll();
});

test("a table folder that is missing or half there fails the publish, and nothing is deleted", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, restored, dir, ledger } = await folderWithCopy(t, { retryMs: 10 });
  await copy.publish();
  const held = await bucket.keys();
  assert.ok(held.some((key) => key.startsWith("settings.lance/data/")));
  let round = 0;
  /** Makes the folder wrong, publishes a change, and puts the folder right once the publish shows why it waits. */
  const waits = async (wrong: () => Promise<void>, right: () => Promise<void>, why: RegExp) => {
    await wrong();
    const documents = [{ id: `later-${++round}`, kind: "remove" as const }];
    ledger.queue({ job: `later-${round}`, collection: "notes", documents });
    let answered = false;
    const published = copy.publish().then(() => (answered = true));
    await until(() => why.test(String((copy.failure as Error | undefined)?.message)));
    assert.equal(answered, false);
    assert.deepEqual(Object.keys((await bucket.current()).tables), ["documents", "settings"]);
    assert.deepEqual(
      (await bucket.keys()).filter((key) => held.includes(key)),
      held,
    );
    assert.deepEqual(ledger.deletes(), []);
    await right();
    await published;
  };
  const [table, versions, aside] = ["settings.lance", "settings.lance/_versions", "aside"].map(
    (name) => join(dir, name),
  ) as [string, string, string];
  // The table's versions are gone and its folder is there: that is no table.
  await waits(
    () => rename(versions, aside),
    () => rename(aside, versions),
    /lacks the table settings/,
  );
  // The table's folder is gone: nothing says it was dropped, so it is not taken for dropped.
  await waits(
    () => rename(table, aside),
    () => rename(aside, table),
    /lacks the table settings/,
  );
  // The whole folder is missing for a moment, as when its disk is not mounted. Windows lets no
  // folder with an open file go.
  if (process.platform !== "win32")
    await waits(
      async () => {
        await rename(dir, `${dir}-aside`);
        await mkdir(dir);
      },
      async () => {
        // Nothing was made in it, however often the publish was tried.
        await rmdir(dir);
        await rename(`${dir}-aside`, dir);
      },
      /not there/,
    );
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a damaged version never replaces the good one of the copy", { skip: noBucket }, async (t) => {
  const { bucket, copy, dir, work } = await folderWithCopy(t);
  await copy.publish();
  const good = (await bucket.current()).tables;
  const files = () => readdir(join(dir, "documents.lance/data"));
  const versions = () => readdir(join(dir, "documents.lance/_versions"));
  const held = await files();
  const oldest = (await versions())
    .filter((name) => /^\d/.test(name))
    .sort()
    .at(-1)!;
  await work();
  const fresh = (await files()).find((name) => !held.includes(name))!;
  const path = join(dir, "documents.lance/data", fresh);
  const bytes = await readFile(path);
  await truncate(path, bytes.length >> 1);
  await assert.rejects(copy.publish(), { code: "store_corrupt", message: /not of its size/ });
  await rm(path);
  await assert.rejects(copy.publish(), { code: "store_corrupt", message: /lacks a file/ });
  // LanceDB opens an older version when the newest are lost, and gives their numbers to other saves.
  const published = Number(versionOf(good.documents!.match(/\d+\.manifest/)![0]));
  const [last] = (await versions()).filter((name) => good.documents!.includes(name));
  for (const name of await versions())
    if (/^\d/.test(name) && name <= last!) await rm(join(dir, "documents.lance/_versions", name));
  const db = await lancedb.connect(dir);
  const older = await db.openTable("documents");
  for (const more of [0, 1]) {
    await older.delete(`id = 'd${20 + more}'`);
    assert.equal(await older.version(), published + more);
    await assert.rejects(copy.publish(), { code: "store_corrupt", message: /lost the version/ });
    assert.equal(await copy.strays("documents"), true);
  }
  older.close();
  for (const name of await versions())
    if (name !== oldest) await rm(join(dir, "documents.lance/_versions", name));
  await assert.rejects(copy.publish(), { code: "store_corrupt", message: /lost the version/ });
  assert.deepEqual((await bucket.current()).tables, good);
  assert.equal(await copy.complete(), true);
});

test("an erase, then a kill before the publish: the next program's publish leaves the id in no file", {
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, dir, ledger, close } = await folderWithCopy(t);
  const id = "zz-erased-id-zz";
  const queued = ledger.queue({
    job: "removed",
    collection: "notes",
    documents: [{ id, kind: "remove" }],
  });
  await copy.publish();
  ledger.done(queued!.seqs);
  await copy.publish();
  await copy.close();
  close();
  // Another program erases the id and is killed before it publishes.
  const program = `import { writeSync } from "node:fs";
    import { Ledger } from ${JSON.stringify(import.meta.resolve("../../src/ledger.ts"))};
    new Ledger(${JSON.stringify(dir)}).erase("notes", [${JSON.stringify(id)}]);
    writeSync(1, "erased");
    process.kill(process.pid, "SIGKILL");
    writeSync(1, " and went on");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program]);
  assert.equal(await text(child.stdout), "erased");

  const after = new Ledger(dir);
  t.after(() => after.close());
  const next = await BucketCopy.open({ dir, ledger: after, bucket, format });
  t.after(() => next.close());
  await next.publish();
  await next.deleted();
  const keys = await bucket.keys();
  assert.ok(keys.length > 10);
  for (const key of keys) {
    const body = (await bucket.client.send(new GetObjectCommand(bucket.target(key)))).Body!;
    assert.equal(Buffer.from(await body.transformToByteArray()).includes(id), false, key);
  }
});

test("a table set back names files again: they leave the delete list and stay in the copy", {
  skip: noBucket,
}, async (t) => {
  const { bucket, restored, dir, ledger, table } = await folderWithCopy(t, { retryMs: 10 });
  let refuse = false;
  const denied = failing(bucket, (command) => refuse && command === "DeleteObjectCommand");
  const copy = await BucketCopy.open({ dir, ledger, bucket: denied, format, retryMs: 10 });
  t.after(() => copy.close());
  await copy.publish();
  refuse = true;
  const version = await table.version();
  const before = await bucket.keys();
  await table.optimize();
  await copy.publish();
  // A delete that fails is tried again, and shown meanwhile.
  await until(() => !!copy.failure);
  const listed = ledger.deletes();
  assert.ok(listed.filter((name) => name.includes("/data/")).length > 1);

  await table.checkout(version);
  await table.restore();
  await copy.publish();
  assert.deepEqual(
    ledger.deletes().filter((name) => name.includes("/data/") && before.includes(name)),
    [],
  );
  refuse = false;
  await copy.deleted();
  assert.equal(copy.failure, undefined);
  const keys = await bucket.keys();
  assert.deepEqual(
    before.filter((key) => key.includes("/data/") && !keys.includes(key)),
    [],
  );
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a new call ends the pause after a failure and publishes at once", {
  skip: noBucket,
}, async (t) => {
  const { bucket, dir, ledger, restored } = await folderWithCopy(t);
  let down = false;
  const outage = failing(bucket, () => down);
  // Without a new call the next try would come after an hour.
  const copy = await BucketCopy.open({ dir, ledger, bucket: outage, format, retryMs: 3_600_000 });
  t.after(() => copy.close());
  down = true;
  const first = copy.publish();
  await until(() => copy.failure !== undefined);
  down = false;
  await copy.publish();
  await first;
  assert.equal((await restored()).applied.record.mark, ledger.marks().landed);
});

test("a swap that is refused for good is shown, a failed upload in parts is ended, and a close ends a transfer", {
  skip: noBucket,
}, async (t) => {
  const place = realBucket(t);
  const { bucket, dir, ledger } = await folderWithCopy(t, {}, place);
  await truncate(join(dir, "queue/request-1"), 70 * 2 ** 20);
  let [swaps, parts] = [2, 1];
  const refusing = failing(bucket, (command, key) => {
    if (command === "UploadPartCommand" && parts-- > 0) return true;
    if (command !== "PutObjectCommand" || !key.endsWith("/current") || swaps-- <= 0) return false;
    throw new S3ServiceException({
      name: "AccessDenied",
      $fault: "client",
      $metadata: { httpStatusCode: 403 },
    });
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: refusing, format, retryMs: 10 });
  const published = copy.publish();
  await until(() => (copy.failure as Error | undefined)?.message === "killed");
  await until(() => (copy.failure as Error | undefined)?.name === "AccessDenied");
  await published;
  assert.equal(copy.failure, undefined);
  assert.deepEqual(await bucket.unfinished(), []);
  await copy.close();

  // An upload that never ends is ended when the copy is closed, and so is every stream of it:
  // here the start of a body is taken and nothing more.
  const s3 = await throughBucket(t, place);
  const { began } = s3.stall("PUT", "");
  const stalled = bucketOf(t, s3).client;
  await writeFile(join(dir, "queue/large"), Buffer.alloc(8 * 2 ** 20, 1));
  const documents = [{ id: "large", kind: "put" as const }];
  ledger.queue({ job: "large", collection: "notes", documents, file: "queue/large" });
  const client = {
    send: (
      command: { constructor: { name: string }; input: { Key?: string } },
      options?: object,
    ) => {
      if (command.constructor.name !== "PutObjectCommand" || !command.input.Key?.includes("queue/"))
        return bucket.client.send(command as never, options as never);
      return stalled.send(command as never, options as never);
    },
  } as unknown as S3Client;
  const stuck = await BucketCopy.open({ dir, ledger, bucket: { ...bucket, client }, format });
  const lost = stuck.publish();
  await began;
  void stuck.close();
  await assert.rejects(lost, { code: "unavailable" });
  await new Promise((resolve) => setTimeout(resolve, 100));
});
