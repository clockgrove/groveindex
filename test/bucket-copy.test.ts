import assert from "node:assert/strict";
import { cp, readdir, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  adopt,
  type Bucket,
  BucketCopy,
  type Current,
  Replaced,
  restore,
} from "../src/bucket-copy.ts";
import { COPIED, Ledger } from "../src/ledger.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { copiedFolder, stateOf } from "./helpers/copied-folder.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { startS3 } from "./helpers/s3.ts";

const format = 1;

/**
 * With GROVEINDEX_TEST_BUCKET, GROVEINDEX_TEST_ENDPOINT and the AWS credentials set, the tests run
 * against that bucket, each under its own prefix below GROVEINDEX_TEST_PREFIX. Those that need a
 * reply lost at a chosen moment, or a bucket that ignores conditions, run on the local one only.
 */
const REAL = process.env.GROVEINDEX_TEST_BUCKET;
const local = REAL ? { skip: "needs a bucket whose replies the test can lose" } : {};

type Local = Awaited<ReturnType<typeof startConditionalS3>>;

function bucketOf(
  t: TestContext,
  s3: Pick<Local, "endpoint" | "region" | "bucket" | "credentials"> | undefined,
) {
  const client = s3
    ? // The local bucket does not take the checksum the client appends to a body read from disk.
      new S3Client({ ...s3, forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED" })
    : new S3Client({
        endpoint: process.env.GROVEINDEX_TEST_ENDPOINT,
        region: "auto",
        forcePathStyle: true,
      });
  t.after(() => client.destroy());
  const prefix = `${process.env.GROVEINDEX_TEST_PREFIX ?? "copy"}/${randomUUID()}`;
  const target = (key: string) => ({ Bucket: s3?.bucket ?? REAL!, Key: `${prefix}/${key}` });
  /** Every request sent: the command and the key. */
  const sent: string[] = [];
  const counted = {
    send: (command: { constructor: { name: string }; input: { Key?: string } }) => {
      sent.push(`${command.constructor.name} ${command.input.Key?.slice(prefix.length + 1) ?? ""}`);
      return client.send(command as never);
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
  const send = async (command: { constructor: { name: string }; input: { Key?: string } }) => {
    if (await stop(command.constructor.name, command.input.Key ?? "")) throw new Error("killed");
    return bucket.client.send(command as never);
  };
  return { ...bucket, client: { send } as unknown as S3Client };
}

async function folderWithCopy(t: TestContext, options: { retryMs?: number } = {}) {
  const s3 = REAL ? undefined : await startConditionalS3(t);
  const bucket = bucketOf(t, s3);
  const folder = await copiedFolder(t);
  await folder.work();
  const copy = await BucketCopy.open({ ...folder, bucket, format, ...options });
  t.after(() => copy.close());
  const restored = async () => {
    const dir = await tempDir("restored");
    t.after(() => cleanup(dir));
    return { dir, applied: await restore(bucket, dir, { format }) };
  };
  return { s3, bucket, copy, restored, ...folder };
}

test("a folder is published and restored, and an idle folder sends nothing", async (t) => {
  const { bucket, copy, restored, dir, work, ledger } = await folderWithCopy(t);
  await copy.publish();
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
  assert.deepEqual(Object.keys(ledger.marks()), ["landed"]);
  assert.deepEqual(ledger.outbox(), []);

  const before = bucket.sent.length;
  await copy.publish();
  assert.equal(bucket.sent.length, before);

  // The next publish carries a change file for each ledger transaction of the save, and deletes
  // what its swap left unnamed.
  const first = await bucket.current();
  await work();
  await copy.publish();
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

test("a bucket that ignores a write's condition is refused at start", local, async (t) => {
  const bucket = bucketOf(t, await startS3(t));
  const folder = await copiedFolder(t);
  await assert.rejects(BucketCopy.open({ ...folder, bucket, format }), {
    code: "store_settings_invalid",
  });
  assert.deepEqual(await bucket.keys(), []);
});

test("a program killed at any upload of a publish leaves a copy the next one completes", async (t) => {
  const s3 = REAL ? undefined : await startConditionalS3(t);
  const made = await copiedFolder(t);
  await made.work();
  made.close();
  const expected = await stateOf(made.dir);
  for (let kill = 1, killed = true; killed; kill++) {
    const [dir, to] = [await tempDir("killed"), await tempDir("killed-restored")];
    await cp(made.dir, dir, { recursive: true });
    const bucket = bucketOf(t, s3);
    const ledger = new Ledger(dir);
    // The start's check makes three uploads of its own.
    let uploads = -3;
    let first: BucketCopy | undefined;
    const dying = failing(bucket, (command) => {
      if (!/^(Put|Complete)/.test(command) || ++uploads !== kill) return false;
      first?.close();
      return true;
    });
    first = await BucketCopy.open({ dir, ledger, bucket: dying, format });
    killed = await first.publish().then(
      () => false,
      () => true,
    );
    // The last kill is at the swap itself: the mark is written and `current` was never sent.
    if (killed) assert.deepEqual(Object.keys(ledger.marks()), ["sending"]);
    const second = await BucketCopy.open({ dir, ledger, bucket, format });
    await second.publish();
    await restore(bucket, to, { format });
    assert.deepEqual(await stateOf(to), expected, `killed at upload ${kill}`);
    ledger.close();
    await cleanup(dir, to);
  }
});

/** Answers true once `done` holds. */
async function until(done: () => boolean): Promise<true> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
  return true;
}

test("a publish that failed is followed by another commit, and both arrive", async (t) => {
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
  failed.close();
  await assert.rejects(lost, { code: "unavailable" });
  await work();
  await copy.publish();
  assert.equal((await bucket.current()).ledger.changes, 4);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a program killed after its swap landed finds its own mark in `current`", async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  await work();
  // The swap reaches the bucket, and the program dies before it sees the reply.
  let dying: BucketCopy | undefined;
  const client = {
    send: async (command: { constructor: { name: string }; input: { Key?: string } }) => {
      const reply = await bucket.client.send(command as never);
      if (
        command.constructor.name !== "PutObjectCommand" ||
        !command.input.Key?.endsWith("/current")
      )
        return reply;
      dying?.close();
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
  assert.deepEqual(ledger.marks(), { landed: marks.sending });
  assert.deepEqual(ledger.outbox(), []);
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
});

test("a swap is settled by reading `current`, and tried again until it lands", local, async (t) => {
  const { s3: proxy, bucket, copy, restored, dir, work } = await folderWithCopy(t, { retryMs: 10 });
  const s3 = proxy!;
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

test("of two servers that start at once one becomes the writer, and the late one deletes nothing", async (t) => {
  const { s3, bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  const [a, b] = [await tempDir("adopt-a"), await tempDir("adopt-b")];
  t.after(() => cleanup(a, b));
  s3?.collide((key) => key.endsWith("/current"));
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
  await copy.tidy();
  const late = (await bucket.keys()).filter((key) => !held.includes(key));
  assert.ok(late.length > 1);
  assert.deepEqual(
    (await bucket.keys()).filter((key) => held.includes(key)),
    held,
  );
  assert.deepEqual(Object.keys(ledger.marks()).sort(), ["landed", "sending"]);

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
  await writer.tidy();
  assert.deepEqual(
    (await bucket.keys()).filter((key) => late.includes(key)),
    [],
  );
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(won));
});

test("a planned handover from a record that is behind is refused, and lands after catching up", async (t) => {
  const { bucket, copy, restored, dir, work } = await folderWithCopy(t);
  await copy.publish();
  const follower = await restored();
  await work();
  await copy.publish();
  assert.equal(await adopt(bucket, follower.dir, { format, applied: follower.applied }), undefined);
  // A folder that a program has open is not restored.
  const open = new Ledger(follower.dir);
  await assert.rejects(restore(bucket, follower.dir, { format }), { code: "store_locked" });
  open.close();
  const applied = await restore(bucket, follower.dir, { format });
  const taken = await adopt(bucket, follower.dir, { format, applied });
  assert.deepEqual(await stateOf(follower.dir), await stateOf(dir));
  const ledger = new Ledger(follower.dir);
  t.after(() => ledger.close());
  assert.deepEqual(ledger.marks(), { landed: taken!.record.mark });
  await assert.rejects(copy.publish({ base: true }), Replaced);
});

test("a restore that was killed half way is done again, and one whose file is gone goes on", async (t) => {
  const { bucket, copy, dir, table, work } = await folderWithCopy(t);
  await copy.publish();
  const to = await tempDir("half");
  t.after(() => cleanup(to));
  let downloads = 0;
  const dying = failing(bucket, (command) => command === "GetObjectCommand" && ++downloads === 12);
  await assert.rejects(restore(dying, to, { format }), /killed/);
  assert.equal((await readdir(to)).includes("ledger.db"), false);
  assert.ok((await readdir(to, { recursive: true })).length > 5);

  // The next one keeps the files that are there.
  const gets = () => bucket.sent.filter((line) => line.startsWith("GetObject")).length;
  const before = gets();
  await restore(bucket, to, { format });
  const again = gets() - before;
  assert.deepEqual(await stateOf(to), await stateOf(dir));
  const parts = async (folder: string) =>
    (await readdir(folder, { recursive: true })).filter((name) => name.endsWith(".part"));
  assert.deepEqual(await parts(to), []);

  // While another restore downloads, the writer publishes with a new ledger base and deletes
  // what the swap left unnamed: a file the restore still wants is gone, so it reads `current`
  // again and goes on from there, and nothing of the older record stays beside what is named.
  const racing = await tempDir("racing");
  t.after(() => cleanup(racing));
  let published = false;
  const raced = failing(bucket, async (command, key) => {
    if (command !== "GetObjectCommand" || published || !key.endsWith(".base")) return false;
    published = true;
    await work();
    await table.optimize({ cleanupOlderThan: new Date() });
    await copy.publish({ base: true });
    return false;
  });
  const first = (await bucket.current()).mark;
  const whole = gets();
  const applied = await restore(raced, racing, { format });
  assert.ok(again < gets() - whole - 5);
  assert.notEqual(applied.record.mark, first);
  assert.deepEqual(await stateOf(racing), await stateOf(dir));
  assert.deepEqual(await parts(racing), []);
  assert.equal((await readdir(join(racing, "documents.lance", "_versions"))).length, 1);
});

test("a commit during a publish is not counted as published before the swap that holds it", async (t) => {
  const s3 = REAL ? undefined : await startConditionalS3(t);
  const bucket = bucketOf(t, s3);
  const { dir, ledger, table, work } = await copiedFolder(t);
  await work();
  // The ledger's changes are taken before the table's version is chosen. A save that commits in
  // between is then in the published table and not in the published ledger, where it is done
  // again; the other order would count its changes, a removal among them, one swap early.
  let committed = false;
  const during = failing(bucket, async (command, key) => {
    if (committed || command !== "PutObjectCommand" || !key.endsWith(".base")) return false;
    committed = true;
    await table.delete("id = 'd700'");
    ledger.queue({
      job: "between",
      collection: "notes",
      documents: [{ id: "d700", kind: "remove" }],
    });
    return false;
  });
  const copy = await BucketCopy.open({ dir, ledger, bucket: during, format });
  t.after(() => copy.close());
  await copy.publish();
  assert.equal((await bucket.current()).ledger.through, 0);
  assert.deepEqual(
    ledger.outbox().map(({ n }) => n),
    [1],
  );
  const to = await tempDir("between");
  t.after(() => cleanup(to));
  await restore(bucket, to, { format });
  const [held, source] = [await stateOf(to), await stateOf(dir)];
  assert.deepEqual(held.answers, source.answers);
  assert.notDeepEqual(held.ledger, source.ledger);
  await copy.publish();
  assert.deepEqual(ledger.outbox(), []);
  await restore(bucket, to, { format });
  assert.deepEqual(await stateOf(to), source);
});

test("tidy deletes strays and unfinished uploads, and nothing when `current` is not its own", async (t) => {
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

  // With a change unpublished or a swap in doubt, an upload may be running: nothing is deleted.
  ledger.mark("sending", "in doubt");
  await copy.tidy();
  ledger.mark("sending", undefined);
  assert.equal((await bucket.keys()).length, named.length + 2);
  await copy.tidy();
  assert.deepEqual(await bucket.keys(), named);
  assert.deepEqual(await bucket.unfinished(), []);
  const { dir: whole } = await restored();
  assert.equal((await stat(join(whole, "queue/request-1"))).size, 70 * 2 ** 20);
  assert.deepEqual(await stateOf(whole), await stateOf(dir));

  // `current` deleted: it is not this folder's, so nothing is deleted and nothing is published.
  await stray("documents.lance/data/stray.lance");
  await bucket.client.send(new DeleteObjectCommand(bucket.target("current")));
  await copy.tidy();
  assert.deepEqual(
    await bucket.keys(),
    [...named, "documents.lance/data/stray.lance"].sort().filter((key) => key !== "current"),
  );
  await work();
  await assert.rejects(copy.publish(), Replaced);
});

test("the ledger goes up as a base and change files, with a new base at each of its causes", async (t) => {
  const { bucket, copy, restored, dir, ledger, work } = await folderWithCopy(t);
  await copy.publish();
  const bases = [(await bucket.current()).ledger.base];
  const next = async (options?: { base: boolean }) => {
    await copy.publish(options);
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
  assert.deepEqual([(await next({ base: true })).changes, bases.length], [0, 3]);
  // A layout of the copied tables that is not the one the base was cut with.
  const record = await bucket.current();
  record.ledger.layout = "another";
  await bucket.client.send(
    new PutObjectCommand({ ...bucket.target("current"), Body: JSON.stringify(record) }),
  );
  const again = await BucketCopy.open({ dir, ledger, bucket, format });
  await work();
  await again.publish();
  assert.notEqual((await bucket.current()).ledger.base, bases.at(-1));
  assert.deepEqual(await stateOf((await restored()).dir), await stateOf(dir));
  assert.equal((await bucket.keys()).filter((key) => key.startsWith("ledger/")).length, 1);

  // A base holds the copied tables only, and no freed page.
  const now = (await bucket.current()).ledger;
  const scratch = await tempDir("base");
  t.after(() => cleanup(scratch));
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
  await stops(/tables/);

  const baseWith = async (change: (db: DatabaseSync) => void) => {
    await writeFile(join(scratch, "changed.db"), whole);
    const db = new DatabaseSync(join(scratch, "changed.db"));
    change(db);
    db.close();
    const bytes = await readFile(join(scratch, "changed.db"));
    await put(name, bytes);
    await put(
      "current",
      JSON.stringify({ ...fits, ledger: { ...fits.ledger, size: bytes.length } }),
    );
  };
  await put(`${name}.2`, two);
  await baseWith((db) => db.exec("ALTER TABLE documents ADD COLUMN extra TEXT"));
  await stops(/tables/);
  await baseWith((db) => db.exec("DELETE FROM documents; DELETE FROM jobs"));
  await stops(/does not fit its base/);
  await assert.rejects(restore(bucket, to, { format: 2 }), { code: "index_format_unsupported" });
});
