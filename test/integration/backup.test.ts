import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { type BackupOptions, Backups, type Manifest } from "../../src/backup.ts";
import { type Bucket, BucketCopy, type Current, follow, Replaced } from "../../src/bucket-copy.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { bearer } from "../helpers/access.ts";
import { noBucket, realBucket } from "../helpers/bucket.ts";
import { copiedFolder } from "../helpers/copied-folder.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const format = FOLDER_FORMAT_VERSION;
const timeout = 300_000;
type Send = (command: { input: { Key?: string } }, options?: object) => Promise<unknown>;

/** A folder with a copy, a place for its snapshots, and what takes them. */
async function place(t: TestContext) {
  const s3 = realBucket(t);
  const { endpoint, region, credentials } = s3;
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const below = (name: string): Bucket => ({
    client,
    target: (key) => ({ Bucket: s3.bucket, Key: `${s3.prefix}/${name}/${key}` }),
  });
  const [bucket, kept] = [below("copy"), below("backup")];
  /** The same place, where `seen` is awaited before each request. */
  const watched = (of: Bucket, seen: (name: string, key: string, options?: object) => unknown) => ({
    ...of,
    client: {
      send: async (command: { input: { Key?: string } }, options?: object) => {
        const key = command.input.Key?.slice(of.target("").Key.length) ?? "";
        await seen(command.constructor.name, key, options);
        return (client.send.bind(client) as unknown as Send)(command, options);
      },
    } as unknown as S3Client,
  });
  const folder = await copiedFolder(t);
  await folder.work();
  const copy = await BucketCopy.open({ ...folder, bucket, format });
  t.after(() => copy.close());
  const backups = (o: Partial<BackupOptions> = {}, from = bucket) => {
    const made = new Backups({
      bucket: kept,
      source: {
        dir: folder.dir,
        ledger: folder.ledger,
        bucket: from,
        admit() {},
        reach: () => copy.publish().then(() => true),
      },
      ...o,
    });
    t.after(() => made.close());
    return made;
  };
  const read = async (from: Bucket, key: string) => {
    const got = await client.send(new GetObjectCommand(from.target(key)));
    return Buffer.from(await got.Body!.transformToByteArray());
  };
  const keys = async (from: Bucket) => {
    const { Bucket, Key: Prefix } = from.target("");
    const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix }));
    return (page.Contents ?? []).map(({ Key }) => Key!.slice(Prefix.length));
  };
  const manifest = async (id: string) => {
    const name = (await keys(kept)).find((key) => key.startsWith(`${id}/manifest-`))!;
    return JSON.parse((await read(kept, name)).toString()) as Manifest;
  };
  /** Every file the snapshot names is there, with the bytes it had in the folder's copy. */
  const whole = async (id: string, hashes?: Map<string, string>) => {
    const { files } = await manifest(id);
    for (const [name, [key, size]] of Object.entries(files)) {
      const bytes = await read(kept, key);
      assert.equal(bytes.length, size, name);
      if (hashes) assert.equal(sha256Hex(bytes), hashes.get(name), name);
    }
    return files;
  };
  const hashes = async () => {
    const all = new Map<string, string>();
    for (const key of await keys(bucket)) all.set(key, sha256Hex(await read(bucket, key)));
    return all;
  };
  return {
    s3,
    bucket,
    kept,
    watched,
    copy,
    backups,
    read,
    keys,
    manifest,
    whole,
    hashes,
    ...folder,
  };
}

const taken = async (from: Backups, o?: { keepMs: number }) => (await from.take(o)).done;

test("a snapshot has every file of the copy, a later one adds only new files, and each can go", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { bucket, kept, backups, work, copy, keys, read, manifest, whole, hashes } = await place(t);
  const own = backups();
  const first = await taken(own);
  const files = await whole(first.id, await hashes());
  const { record } = await manifest(first.id);
  assert.deepEqual(record, JSON.parse((await read(bucket, "current")).toString()));
  assert.ok(
    Object.keys(files).some((name) => name.startsWith("queue/")),
    "the waiting work too",
  );

  await work();
  const second = await taken(own);
  const later = await whole(second.id, await hashes());
  const shared = Object.entries(later).filter(([, [key]]) => key.startsWith(`${first.id}/`));
  assert.ok(shared.length > 0, "files that did not change are not sent again");
  for (const [name, [key]] of shared) assert.deepEqual(files[name]![0], key);

  // The first goes. What the second names of it stays.
  await own.drop(first.id);
  await until(
    async () => !(await keys(kept)).some((key) => key.startsWith(`${first.id}/manifest`)),
  );
  await until(async () => own.holding().backups?.length === 1);
  await whole(second.id);
  const named = new Set(Object.values(later).map(([key]) => key));
  const left = (await keys(kept)).filter((key) => key.startsWith(`${first.id}/`));
  assert.deepEqual(
    left.filter((key) => !named.has(key)),
    [],
  );
  assert.deepEqual(
    (await own.list()).snapshots.map(({ id }) => id),
    [second.id],
  );

  // Another index's snapshots, and a place that holds anything else, are left alone.
  await copy.publish();
  const theirs = await place(t);
  const wrong = theirs.backups({ bucket: kept });
  await assert.rejects(wrong.take(), /of another index/);
  await assert.rejects(theirs.backups({ bucket }).take(), /not snapshots/);
});

test("a server that read the record before a snapshot began deletes nothing under it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { kept, watched, backups, work, whole, keys } = await place(t);
  const own = backups();
  const first = await taken(own, { keepMs: 1 });
  await work();
  await taken(own);
  const before = (await keys(kept)).filter((key) => key.startsWith(first.id));
  // The late server reads the manifests just before it deletes. A snapshot begins there.
  let begun: Promise<{ id: string; done: Promise<unknown> }> | undefined;
  const deleted: string[] = [];
  const late = backups({
    bucket: watched(kept, async (name, key) => {
      if (name === "DeleteObjectCommand") deleted.push(key);
      if (name === "GetObjectCommand" && key.includes("/manifest-"))
        await (begun ??= backups().take());
    }),
  });
  late.start();
  await until(async () => begun !== undefined);
  const { id, done } = await begun!;
  await done;
  await whole(id);
  assert.deepEqual(deleted, []);
  assert.ok(before.length > 0);
});

test("a snapshot whose manifest names files by other names than a copy's is not restored", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, backups, kept, keys, manifest } = await place(t);
  const { id } = await taken(backups());
  const held = await manifest(id);
  const key = (await keys(kept)).find((name) => name.startsWith(`${id}/manifest-`))!;
  const { signal } = new AbortController();
  assert.deepEqual((await backups().pick(id, signal)).manifest, held);
  const files = { ...held.files, "a.lance/../../out": [key, 1] };
  await s3.put(`backup/${key}`, Buffer.from(JSON.stringify({ ...held, files })));
  await assert.rejects(backups().pick(id, signal), { code: "store_corrupt" });
});

test("a copy that hangs holds its deletes up for a bounded time, and the snapshot goes on", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { bucket, dir, ledger, copy, watched, backups, whole, hashes } = await place(t);
  await copy.publish();
  let reads = 0;
  let freed = false;
  const hanging = watched(bucket, async (name, key, options) => {
    // The second read of the ledger's base is the one that is made while the lock is held.
    if (name !== "GetObjectCommand" || !/^ledger\/[^/]*$/.test(key) || ++reads !== 2) return;
    assert.equal(tryLock(dir, "delete"), undefined, "the lock is held");
    const { abortSignal } = options as { abortSignal: AbortSignal };
    await new Promise((_, reject) => {
      abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
    }).finally(() => {
      freed = true;
    });
  });
  const { id } = await taken(backups({ holdMs: 3_000 }, hanging));
  assert.ok(freed && reads > 2, `${reads} reads`);
  await whole(id, await hashes());
  assert.ok(ledger.marks().landed);
});

test("a replaced server deletes no file that another one has put back", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, bucket, copy, ledger, dir, read, keys } = await place(t);
  await copy.publish();
  const record = JSON.parse((await read(bucket, "current")).toString()) as Current;
  const listed = Object.values(record.tables)[0]!;
  const failures: unknown[] = [];
  const late = await BucketCopy.open({
    dir,
    ledger,
    bucket,
    format,
    onFailure: (error) => failures.push(error),
  });
  t.after(() => late.close());
  // Another server takes the copy over, and names the file that this one is still to delete.
  await s3.put("copy/current", Buffer.from(JSON.stringify({ ...record, mark: "another" })));
  ledger.toDelete([listed]);
  await late.deleted().catch(() => {});
  await until(async () => failures.some((error) => error instanceof Replaced));
  assert.ok((await keys(bucket)).includes(listed));
});

test("a follower takes a table of an earlier version for a new one", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, bucket, copy, work, read, keys } = await place(t);
  await copy.publish();
  const before = new Map<string, Buffer>();
  for (const key of await keys(bucket)) before.set(key, await read(bucket, key));
  await work();
  await copy.publish();
  const dir = await tempDir("follower");
  cleanupLast(t, dir);
  const from = (await follow(bucket, dir, { format }))!;
  // What a restore does: the earlier record, and the files it names.
  for (const [key, bytes] of before) if (key !== "current") await s3.put(`copy/${key}`, bytes);
  await s3.put("copy/current", before.get("current")!);
  const next = (await follow(bucket, dir, { format, from }))!;
  assert.equal(next.reset, true);
  for (const key of Object.values(next.record.tables)) {
    const [table, , file] = key.split("/");
    const name = file!.slice(0, file!.lastIndexOf("."));
    await readFile(join(dir, table!, "_versions", name));
    const later = from.record.tables[table!.slice(0, -".lance".length)]!;
    if (later === key) continue;
    const held = later.split("/")[2]!;
    await assert.rejects(
      readFile(join(dir, table!, "_versions", held.slice(0, held.lastIndexOf(".")))),
    );
  }
});

test("the status names the snapshots that can still hold a removed document, until they are gone", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = realBucket(t);
  const env = { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey };
  const at = (name: string) => ({
    uri: `${s3.root}/${name}`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env,
  });
  const dir = await tempDir("backup-removal");
  cleanupLast(t, dir);
  const index = (await openIndex({
    backend: "local",
    dir,
    store: { dir, copy: { ...at("copy"), backup: at("backup") } },
    collection: "notes",
    embedder: new ScriptedEmbedder(16),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  const { backups } = index.lanceStore!.copy!;
  const bucket = copyBucket(at("copy"));
  t.after(() => bucket.close());
  await index.put(["a", "b"].map((id) => ({ id, markdown: `${id} is a note` })));
  const holding = await taken(backups!);
  assert.deepEqual((await index.status()).removal, { complete: true });
  await index.remove(["a"]);
  const names = async () => (await index.status()).removal?.backups?.map(({ id }) => id);
  assert.deepEqual(await names(), [holding.id]);
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual(await names(), [holding.id], "the index and its copy are free of it");

  const free = await taken(backups!);
  assert.deepEqual(await names(), [holding.id]);
  await backups!.drop(holding.id);
  await until(async () => (await names()) === undefined);
  assert.deepEqual(
    (await backups!.list()).snapshots.map(({ id }) => id),
    [free.id],
  );
});

test("a server takes snapshots by itself and when asked, and a restart does not take another", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = realBucket(t);
  const env = {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  };
  const dir = await tempDir("backup-server");
  cleanupLast(t, dir);
  const flags = ["--index", dir, "--copy", `${s3.root}/copy`, "--copy-endpoint", s3.endpoint];
  const serve = () =>
    serveProcess(t, [...flags, "--backup", `${s3.root}/backup`, "--backup-every", "24h"], env);
  await assert.rejects(
    serveProcess(t, [...flags, "--backup", `${s3.root}/copy/inside`], env),
    /place of their own/,
  );
  const first = await serve();
  const client = new GroveIndexClient({ url: first.url, key: bearer });
  await client.put({ id: "a", markdown: "a is a note" });
  await until(async () => (await client.snapshots()).snapshots.length === 1, 100_000);
  const [scheduled] = (await client.snapshots()).snapshots;
  assert.equal(scheduled!.scheduled, true);

  process.env.GIDX_TEST_KEY = bearer;
  t.after(() => delete process.env.GIDX_TEST_KEY);
  const run = async (url: string, ...args: string[]) => {
    const { code, stdout, stderr } = await gidx([
      "--server",
      url,
      "--server-key-env",
      "GIDX_TEST_KEY",
      "--json",
      ...args,
    ]);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  };
  const asked = await run(first.url, "snapshot", "--keep", "90d");
  assert.equal(Date.parse(asked.until) - Date.parse(asked.at), 90 * 86_400_000);
  first.child.kill("SIGTERM");
  await first.closed;

  const second = await serve();
  const again = new GroveIndexClient({ url: second.url, key: bearer });
  await until(async () => (await again.status()).backup?.last !== undefined);
  const { backup } = await again.status();
  assert.equal(Date.parse(backup!.next!) - Date.parse(scheduled!.at), 86_400_000);
  await run(second.url, "snapshots", "--delete", asked.id);
  const { snapshots } = await run(second.url, "snapshots");
  assert.deepEqual(
    snapshots.map(({ id }: { id: string }) => id),
    [scheduled!.id],
  );
});
