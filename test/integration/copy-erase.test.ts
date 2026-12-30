import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CreateMultipartUploadCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { connect } from "@lancedb/lancedb";
import { adopt, type Current, follow, restore } from "../../src/bucket-copy.ts";
import { normalize } from "../../src/embedder.ts";
import { adoptCopy, copyBucket, Follower } from "../../src/folder-copy.ts";
import { ADOPTING, FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import type { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { FolderSaves } from "../../src/step.ts";
import { syncSource } from "../../src/sync-source.ts";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { startServer } from "../../src/index.ts";
import { bearer, keys } from "../helpers/access.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { ledgerOf } from "../helpers/copied-folder.ts";
import { filesOf, forms } from "../helpers/erased.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { picture, pictures } from "../helpers/pictures.ts";
import { until } from "../helpers/until.ts";

const WORD = "zebrafishpassphrase";
const timeout = 300_000;
const format = FOLDER_FORMAT_VERSION;

/** Vectors with no two numbers alike, so a part of one is found in no other. */
class DenseEmbedder extends ScriptedEmbedder {
  override async embedTexts(texts: string[]) {
    return texts.map((text) => {
      const bytes = createHash("shake256", { outputLength: 4 * this.dimension }).update(text);
      const numbers = new Uint32Array(new Uint8Array(bytes.digest()).buffer);
      return normalize(Float32Array.from(numbers, (n) => n / 2 ** 32 - 0.5));
    });
  }
}
const embedder = new DenseEmbedder(256);

/** An index folder with a copy in a bucket, opened as a program that publishes it. */
async function place(t: TestContext) {
  const s3 = await throughBucket(t);
  const env = { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey };
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env,
  };
  const bucket = copyBucket(copy);
  t.after(() => bucket.close());
  const dir = await tempDir("copy-erase");
  cleanupLast(t, dir);
  const open = async (
    at = dir,
    to: typeof copy & { savedInCopy?: true } = copy,
    by: ScriptedEmbedder = embedder,
  ) => {
    const index = (await openIndex({
      backend: "local",
      dir: at,
      store: { dir: at, copy: to },
      collection: "notes",
      embedder: by,
      fields: { owner: "string" },
    })) as LocalIndex;
    // An index that a failed test leaves open keeps the process alive.
    t.after(() => index.close());
    const { store } = index as unknown as { store: LanceStore };
    return { index, store, published: () => store.copy!.reach(true) };
  };
  /** The folder `at` opened to read, as a follower's is. */
  const reader = async (at: string) =>
    (await openIndex({
      backend: "local",
      dir: at,
      store: { dir: at },
      collection: "notes",
      embedder,
      fields: { owner: "string" },
      readOnly: true,
    })) as LocalIndex;
  /** Every object of the copy: its name and its bytes. */
  const objects = async () => {
    const page = await bucket.client.send(
      new ListObjectsV2Command({ ...bucket.target(""), Prefix: `${s3.prefix}/copy/` }),
    );
    return Promise.all(
      (page.Contents ?? []).map(async ({ Key }) => {
        const got = await bucket.client
          .send(new GetObjectCommand({ ...bucket.target(""), Key }))
          .catch((error) => {
            // Deleted since the listing, so the copy does not hold it.
            if (error.name !== "NoSuchKey") throw error;
          });
        const name = Key!.slice(s3.prefix.length + 1);
        return got && { name, bytes: Buffer.from(await got.Body!.transformToByteArray()) };
      }),
    ).then((all) => all.filter((object) => object !== undefined));
  };
  const current = async () =>
    JSON.parse(
      (await objects()).find(({ name }) => name === "copy/current")!.bytes.toString(),
    ) as Current;
  const restored = async () => {
    const to = await tempDir("copy-restored");
    cleanupLast(t, to);
    await restore(bucket, to, { format });
    return to;
  };
  return { s3, bucket, copy, dir, open, reader, objects, current, restored };
}

const ordinary = Array.from({ length: 30 }, (_, i) => ({
  id: `note-${i}`,
  markdown: `an ordinary note ${i} about bridges`,
  fields: { owner: "ordinary" },
}));

test("a removed document is in no file of the folder, no object of the copy and no upload", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, bucket, dir, open, objects, restored } = await place(t);
  const { index, published } = await open();
  t.after(() => index.close());
  const texts = [`${WORD}one`, `${WORD}two`, `${WORD}three`];
  const vectors = await embedder.embedTexts(texts);
  const planted = texts.map((markdown, i) => ({
    id: `${WORD}-id-${i}`,
    markdown,
    fields: { owner: `${WORD}-owner-${i}` },
  }));
  const wanted = [
    ...[WORD].flatMap((text) => forms(Buffer.from(text))),
    ...vectors.flatMap((v) =>
      forms(Buffer.from(v.buffer, v.byteOffset, v.byteLength).subarray(0, 32)),
    ),
  ];
  const holding = (all: { name: string; bytes: Buffer }[]) =>
    all.filter(({ bytes }) => wanted.some((form) => bytes.includes(form))).map(({ name }) => name);

  await index.put([...ordinary, ...planted.slice(0, 2)]);
  // The third goes through a job, whose queue file holds it, and waits there for a while.
  const jobs = await index.jobs();
  const { job } = await index.submit({ documents: planted[2]! });
  await jobs.wait(job);
  const waiting = await index.submit({
    documents: { id: `${WORD}-id-late`, markdown: `${WORD}late`, fields: { owner: WORD } },
  });
  await index.controlJob(waiting.job, "pause");
  await until(published);
  const held = holding(await objects());
  for (const part of ["/data/", "/queue/", "/ledger/"])
    assert.ok(
      held.some((name) => name.includes(part)),
      `the copy held it under ${part}`,
    );
  // What a replaced server, or one that was killed in an upload, left in the bucket.
  await bucket.client.send(
    new PutObjectCommand({ ...bucket.target(`vectors.lance/data/${WORD}.lance`), Body: WORD }),
  );
  await bucket.client.send(new CreateMultipartUploadCommand(bucket.target(`queue/${WORD}`)));
  assert.deepEqual(await s3.unfinished(), [`copy/queue/${WORD}`]);

  // A removal is answered once the copy has it: a restore no longer finds the documents.
  const removed = await index.remove({ all: true });
  assert.deepEqual([removed.removed, removed.queued, removed.job], [33, 1, undefined]);
  await index.put(ordinary);
  assert.equal((await index.status()).removal?.complete, false);
  assert.ok(holding(await objects()).length > 0, "its files are still in the copy");
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual((await index.status()).removal, { complete: true });

  assert.deepEqual(holding(await filesOf(dir)), []);
  assert.deepEqual(holding(await objects()), []);
  assert.deepEqual(await s3.unfinished(), []);
  const copy = await restored();
  assert.deepEqual(holding(await filesOf(copy)), []);
  assert.equal((await index.find({ words: "bridges", limit: 50 })).hits.length, 30);
  await index.controlJob(waiting.job, "resume");
  assert.equal((await jobs.wait(waiting.job)).superseded, 1);

  // A removal that takes only a waiting save away erases it too, and the indexed document stays.
  const again = await index.submit({
    documents: { id: "note-0", markdown: `${WORD}again`, fields: { owner: `${WORD}-again` } },
  });
  await index.controlJob(again.job, "pause");
  await until(published);
  assert.ok(holding(await objects()).length > 0);
  const only = await index.remove({
    filter: [{ field: "owner", op: "=", value: `${WORD}-again` }],
  });
  assert.deepEqual([only.removed, only.queued], [0, 1]);
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual(holding(await filesOf(dir)), []);
  assert.deepEqual(holding(await objects()), []);
  assert.deepEqual(holding(await filesOf(await restored())), []);
  assert.deepEqual((await index.get({ id: "note-0" }))?.fields, { owner: "ordinary" });
});

test("a removal covers the tables of earlier embedders, in the folder and in the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, copy, open, objects, restored } = await place(t);
  const of = (revision: string) => Object.assign(new DenseEmbedder(256), { revision, paid: true });
  const saved = { ...copy, savedInCopy: true as const };
  const planted = { id: `${WORD}-id`, markdown: `${WORD}one` };
  const [vector] = await embedder.embedTexts([planted.markdown]);
  const wanted = [
    ...forms(Buffer.from(WORD)),
    ...forms(Buffer.from(vector!.buffer, vector!.byteOffset, 32)),
  ];
  const holding = (all: { name: string; bytes: Buffer }[]) =>
    all.filter(({ bytes }) => wanted.some((form) => bytes.includes(form))).map(({ name }) => name);

  const before = await open(dir, saved, of("1"));
  await before.index.put([planted, ...ordinary]);
  await before.index.close();
  const { index } = await open(dir, saved, of("2"));
  t.after(() => index.close());
  await index.sync({ documents: [], rebuild: true });
  await index.put([planted, ...ordinary]);
  assert.ok(holding(await objects()).length > 0);
  await index.remove(planted.id);
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual(holding(await filesOf(dir)), []);
  assert.deepEqual(holding(await objects()), []);
  assert.deepEqual(holding(await filesOf(await restored())), []);
  assert.equal((await index.find({ words: "bridges", limit: 50 })).hits.length, 30);
});

test("a removal leaves no file of a vector index from before, in the folder or in the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, open, objects } = await place(t);
  const { index, store, published } = await open();
  t.after(() => index.close());
  // Enough rows for a vector index, which holds a few bits of every vector.
  const [space] = (store as unknown as { layout: { spaces: { id: string }[] } }).layout.spaces;
  const vectors = await embedder.embedTexts(Array.from({ length: 10_500 }, (_, n) => `row ${n}`));
  await store.batch(async () => {
    await store.upsert(
      vectors.map((vector, n) => ({
        key: `k${n}`,
        tree: "notes",
        id: `d${n}`,
        uri: `doc://${n}`,
        path: `${n}.md`,
        sha256: `h${n}`,
        view: "",
        viewKind: "text" as const,
        text: `row ${n}`,
        vectors: { [space!.id]: vector },
        fields: {},
      })),
    );
    await store.optimize();
  });
  /** The folders of the documents table's indexes. */
  const indexes = (names: string[]) =>
    new Set(
      names.flatMap(
        (name) => /documents_[^/\\]*\.lance[/\\]_indices[/\\]([^/\\]+)[/\\]/.exec(name)?.[1] ?? [],
      ),
    );
  const inFolder = async () => indexes((await filesOf(dir)).map(({ name }) => name));
  const inCopy = async () => indexes((await objects()).map(({ name }) => name));
  await until(published);
  const before = await inFolder();
  // The copy holds the ones the table names now; the folder also those of its last versions.
  const copied = await inCopy();
  assert.ok(copied.size > 0 && [...copied].every((name) => before.has(name)));
  const { layout, table } = store as unknown as {
    layout: { rowsName: string };
    table(name: string, mode: string): Promise<{ listIndices(): Promise<{ indexType: string }[]> }>;
  };
  const kinds = (await (await table.call(store, layout.rowsName, "read")).listIndices()).map(
    ({ indexType }) => indexType,
  );
  assert.ok(kinds.includes("IvfRq"), "the vectors have an index");

  await store.remove(["k7"]);
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  await until(published);
  for (const [where, left] of [
    ["folder", await inFolder()],
    ["copy", await inCopy()],
  ] as const) {
    assert.ok(left.size > 0, `the ${where} has its indexes`);
    assert.deepEqual(
      [...left].filter((name) => before.has(name)),
      [],
      `in the ${where}`,
    );
  }
  const found = await store.query({ vector: { space: space!.id, value: vectors[7]! }, limit: 3 });
  assert.ok(found.length === 3 && !found.some(({ row }) => row.key === "k7"));
});

test("the copy lets go of a table that a reset dropped, and of no table that is only missing", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, dir, open, objects, current, restored } = await place(t);
  const first = await open();
  const { store } = first;
  let { index, published } = first;
  t.after(() => index.close());
  await index.put(ordinary);
  await until(published);
  const before = await current();
  const documents = Object.keys(before.tables).find((name) => name.startsWith("documents_"))!;
  const names = async () => (await objects()).map(({ name }) => name).sort();
  const held = await names();

  // A drop that is stated and not yet published: the program ends while the bucket is down.
  s3.down(true);
  await store.reset({ keepVectors: false });
  assert.equal(await published(), false);
  await index.close();
  s3.down(false);
  assert.deepEqual(await names(), held);
  const older = await restored();
  assert.ok((await readdir(older)).includes(`${documents}.lance`));

  // The next program of the folder publishes the drop.
  ({ index, published } = await open());
  await until(published);
  assert.equal((await current()).tables[documents], undefined);
  assert.deepEqual(await ledgerOf(await restored()), await ledgerOf(dir));
  await index.put(ordinary.slice(0, 3));
  await until(published);
  assert.ok((await current()).tables[documents]);

  // A table that is gone and that no reset dropped: the publish fails, and nothing is deleted.
  const kept = await names();
  const after = await current();
  await index.close();
  await rm(join(dir, `${documents}.lance`), { recursive: true });
  const damaged = await open();
  ({ index, published } = damaged);
  assert.equal(await published(), false);
  assert.match(damaged.store.copy!.status().error?.message ?? "", /lacks the table/);
  assert.deepEqual(await current(), after);
  assert.deepEqual(
    (await names()).filter((name) => kept.includes(name)),
    kept,
  );
});

test("the earlier value of a patched document waits as an earlier version does", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, open, objects } = await place(t);
  const { index, published } = await open();
  t.after(() => index.close());
  const holding = async (text: string) => {
    await until(published);
    const all = [...(await filesOf(dir)), ...(await objects())];
    return all.filter(({ bytes }) => bytes.includes(text)).map(({ name }) => name);
  };
  const saved = (id: string) => ({ id, markdown: "about bridges", fields: { owner: WORD } });
  await index.put([...ordinary, saved("kept")]);
  await index.patch("kept", { owner: "someone" });
  // Changes laid over saves that wait: the values were sent, and no row ever holds them.
  const jobs = await index.jobs();
  const waiting = await index.submit({ documents: [saved("patched"), saved("replaced")] });
  await index.controlJob(waiting.job, "pause");
  await until(published);
  await index.patch("patched", { owner: "someone" });
  await index.put({ ...saved("replaced"), fields: { owner: "someone" } });
  await index.controlJob(waiting.job, "resume");
  await jobs.wait(waiting.job);
  await until(published);
  assert.deepEqual((await index.status()).removal, { complete: true });

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const looks = async () => {
    for (let i = 0; i < 3; i++) {
      await index.finishRemoval();
      t.mock.timers.tick(121_000);
    }
  };
  await looks();
  assert.ok((await holding(WORD)).length > 0, "it waits");
  t.mock.timers.tick(24 * 60 * 60_000);
  await looks();
  assert.deepEqual(await holding(WORD), []);
  const filter = [{ field: "owner", op: "=" as const, value: "someone" }];
  assert.equal((await index.find({ filter })).hits.length, 3);
});

test("an erasure leaves in a waiting job's queue file only what still waits", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, open, objects, restored } = await place(t);
  const { index, published } = await open();
  t.after(() => index.close());
  const holding = async (at = dir) =>
    [...(await filesOf(at)), ...(await objects())]
      .filter(({ bytes }) => bytes.includes(WORD))
      .map(({ name }) => name);
  const jobs = await index.jobs();
  const { job } = await index.submit({
    documents: [
      { id: "removed", markdown: WORD },
      { id: "replaced", markdown: WORD },
      { id: "patched", markdown: "about bridges", fields: { owner: WORD } },
      { id: "late", markdown: "about ferries" },
      { id: "waits", markdown: "about harbours", fields: { owner: "theirs" } },
    ],
  });
  await index.controlJob(job, "pause");
  await until(published);
  assert.ok((await holding()).some((name) => name.includes("queue")));
  await index.remove("removed");
  await index.put({ id: "replaced", markdown: "about towers" });
  await index.patch("patched", { owner: "someone" });
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes while the job waits");
  assert.deepEqual(await holding(), []);
  assert.deepEqual(await holding(await restored()), []);
  // The job has chosen its work and is about to read the file when an erasure writes it again.
  await index.remove("late");
  const saves = FolderSaves.prototype as unknown as { load(...args: unknown[]): Promise<unknown> };
  const load = saves.load;
  let erased: Promise<unknown> | undefined;
  // The job would try again after a read that failed, and hide it.
  const unread: unknown[] = [];
  t.mock.method(saves, "load", async function (this: unknown, ...args: unknown[]) {
    await (erased ??= index.finishRemoval({ now: true }));
    return Reflect.apply(load, this, args).catch((error) => {
      unread.push(error);
      throw error;
    });
  });
  await index.controlJob(job, "resume");
  const { superseded, failed } = await jobs.wait(job);
  assert.ok(erased);
  assert.deepEqual(unread, []);
  assert.deepEqual([superseded, failed], [3, 0]);
  const owner = async (id: string) => (await index.get({ id }))?.fields;
  assert.deepEqual(await owner("patched"), { owner: "someone" });
  assert.deepEqual(await owner("waits"), { owner: "theirs" });
  assert.equal(await owner("removed"), undefined);
});

test("an erasure takes a removed document's media out of a waiting job, and the rest stays", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, copy, objects, restored } = await place(t);
  const store = { dir, copy };
  const holding = async (at = dir) =>
    [...(await filesOf(at)), ...(await objects())]
      .filter(({ bytes }) => bytes.includes(WORD))
      .map(({ name }) => name);
  // Media reaches a job in parts, over HTTP.
  const server = await startServer({ store, embedder: "scripted", keys });
  t.after(() => server.close());
  const client = new GroveIndexClient({ url: server.url, key: bearer });
  const queued = await syncSource(
    client,
    pictures({ removed: [picture(WORD, 3000)], waits: [picture("copper kettle", 3000)] }),
    { wait: false },
  );
  assert.ok("jobs" in queued);
  const job = queued.jobs.at(-1)!;
  const paused = await client.controlJob(job, "pause");
  assert.deepEqual([paused.outcome, paused.committed], ["paused", 0]);
  // The source lists it no more.
  const listed = await syncSource(client, pictures({ waits: [picture("copper kettle", 3000)] }), {
    wait: false,
  });
  assert.ok("jobs" in listed);
  assert.equal((await waitForJob(client, listed.jobs.at(-1)!)).outcome, "committed");
  await server.close();

  const open = async () => {
    const index = (await openIndex({
      backend: "local",
      dir,
      store,
      embedder: new ScriptedEmbedder(),
      fields: {},
    })) as LocalIndex;
    t.after(() => index.close());
    const { store: opened } = index as unknown as { store: LanceStore };
    return { index, published: () => opened.copy!.reach(true) };
  };
  const first = await open();
  await until(first.published);
  for (let looks = 0; !(await first.index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes while the job waits");
  await until(first.published);
  assert.deepEqual(await holding(), []);
  assert.deepEqual(await holding(await restored()), []);
  // The job goes on in a program started since, and the other document has its media.
  await first.index.close();
  const { index } = await open();
  await index.controlJob(job, "resume");
  const done = await (await index.jobs()).wait(job);
  assert.deepEqual([done.committed, done.failed], [1, 0]);
  assert.deepEqual(
    (await index.find({ words: "copper kettle", limit: 1 })).hits.map(({ id }) => id),
    ["waits"],
  );
  assert.equal(await index.get({ id: "removed" }), null);
});

test("a server that saves in its copy has a clean folder when a removal is complete", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, copy, open } = await place(t);
  const { index, store } = await open(dir, { ...copy, savedInCopy: true });
  t.after(() => index.close());
  const holding = async () =>
    (await filesOf(dir)).filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name);
  await index.put([
    ...ordinary,
    { id: "removed", markdown: WORD },
    { id: "patched", markdown: "about bridges", fields: { owner: WORD } },
  ]);
  await index.remove("removed");
  await index.patch("patched", { owner: "someone" });
  const { pins, layout } = store as unknown as {
    pins: Map<string, number>;
    layout: { rowsName: string };
  };
  const shown = () => (store as unknown as { pins: typeof pins }).pins.get(layout.rowsName)!;
  /** A search that goes on until it is let go, and then reads the version it began with. */
  const search = () => {
    const held = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const found = store.published(async () => {
      const table = await (await connect(dir)).openTable(layout.rowsName);
      await table.checkout(shown());
      began.resolve();
      await held.promise;
      return (await table.query().where("_row = 'part'").toArray()).length;
    });
    found.catch(() => {});
    return { began: began.promise, found, letGo: held.resolve };
  };
  const first = search();
  await first.began;
  const before = shown();
  let over = false;
  // Pruning takes a snapshot of running searches each round. Start the second search
  // after the first snapshot and keep it reading through that round.
  const reads = store["reads"];
  const keys = reads.keys.bind(reads);
  const snapshot = Promise.withResolvers<void>();
  const another = Promise.withResolvers<void>();
  let round = 0;
  t.mock.method(reads, "keys", () => {
    (round++ === 0 ? snapshot : another).resolve();
    return keys();
  });
  const erasing = index.finishRemoval({ now: true }).finally(() => {
    over = true;
  });
  await until(async () => (await store.removals()).every((r) => r.rewrittenAt > 0));
  await until(async () => shown() > before);
  await Promise.race([snapshot.promise, erasing]);
  // Searches have moved on. Another one begins, on a version whose file of deleted rows the next
  // save replaces.
  await index.put({ ...ordinary[0]!, markdown: "about other bridges" });
  const second = search();
  await second.began;
  await index.put({ ...ordinary[1]!, markdown: "about more bridges" });
  assert.equal(over, false);
  first.letGo();
  // Two parts for each document.
  assert.equal(await first.found, 62);
  await Promise.race([erasing, another.promise]);
  second.letGo();
  assert.equal(await second.found, 62);
  assert.deepEqual(await erasing, { complete: true });
  assert.deepEqual(await holding(), []);
  assert.equal((await index.find({ words: "bridges", limit: 50 })).hits.length, 31);
});

test("a server that saves in its copy deletes a replaced file after two minutes, once no search reads it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, copy, open } = await place(t);
  const { index, store } = await open(dir, { ...copy, savedInCopy: true });
  t.after(() => index.close());
  await index.put(ordinary);
  const { rowsName } = store["layout"];
  const files = () => readdir(join(dir, `${rowsName}.lance`, "data"));
  const [replaced] = await files();
  const letGo = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  const search = store.published(async () => {
    began.resolve();
    await letGo.promise;
    return (await store["table"](rowsName, "read"))!.countRows();
  });
  await began.promise;
  // LanceDB dates its versions by its own clock, and the upkeep keeps those of the same second.
  await sleep(1100);
  const before = Date.now();
  await index.put(ordinary.map((doc) => ({ ...doc, markdown: `${doc.markdown}, again` })));
  t.mock.timers.enable({ apis: ["Date"], now: before + 60 * 60_000 });
  await store.optimize();
  assert.ok((await files()).includes(replaced!), "a search that began before may read it");
  letGo.resolve();
  assert.ok((await search) > 0);
  // Two minutes before now, the version with this file was the newest.
  t.mock.timers.setTime(before + 120_000);
  await store.optimize();
  assert.ok((await files()).includes(replaced!), "it was replaced less than two minutes ago");
  t.mock.timers.setTime(before + 60 * 60_000);
  // The later version must also land in a different second on LanceDB's native clock.
  await sleep(1100);
  await index.put({ id: "later", markdown: "one more note about bridges" });
  await store.optimize();
  assert.ok(!(await files()).includes(replaced!), "nothing reads it");
  assert.equal((await index.find({ words: "bridges", limit: 50 })).hits.length, 31);
});

test("a removal resumed after a conflict lets a search by example take the lock", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, copy, open } = await place(t);
  const { index, store } = await open(dir, { ...copy, savedInCopy: true });
  t.after(() => index.close());
  await index.put([...ordinary, { id: "removed", markdown: WORD }]);
  await index.remove("removed");
  const letGo = Promise.withResolvers<void>();
  // As a search that records a paid embedder's terms does.
  const search = store.published(async () => {
    await letGo.promise;
    await (await store.hold()).release();
  });
  const rewrite = store["rewrite"].bind(store);
  let tries = 0;
  t.mock.method(
    store as unknown as { rewrite: typeof rewrite },
    "rewrite",
    async (...args: Parameters<typeof rewrite>) => {
      if (++tries === 1) throw new Error("Retryable commit conflict for version 9");
      letGo.resolve();
      return rewrite(...args);
    },
  );
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  await search;
  assert.equal(tries, 2);
});

test("the earlier version of a document saved again waits for a removal's rewrite, or for a day", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, open, objects } = await place(t);
  const { index, published } = await open();
  t.after(() => index.close());
  const holding = async (text: string) => {
    // No publish runs while the files are read.
    await until(published);
    const all = [...(await filesOf(dir)), ...(await objects())];
    return all.filter(({ bytes }) => bytes.includes(text)).map(({ name }) => name);
  };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  /** Looks as a server does, with the time between two looks gone by. */
  const looks = async () => {
    for (let i = 0; i < 3; i++) {
      await index.finishRemoval();
      t.mock.timers.tick(121_000);
    }
  };
  await index.put([...ordinary, { id: "kept", markdown: `${WORD}old` }]);

  // Saved again: the old text starts no rewrite, and no removal waits.
  await index.put({ id: "kept", markdown: "a new text about bridges" });
  // Not complete for the moment in which the copy deletes what its last publish replaced.
  await until(published);
  assert.deepEqual((await index.status()).removal, { complete: true });
  await looks();
  assert.ok((await holding(`${WORD}old`)).length > 0, "it waits");

  // A removal is gone within its time, and what waited goes with its rewrite.
  await index.put({ id: "gone", markdown: `${WORD}gone` });
  await index.remove(["gone"]);
  assert.equal((await index.status()).removal?.complete, false);
  t.mock.timers.tick(121_000);
  await looks();
  // Complete once the copy has let go of its files too.
  await until(published);
  assert.deepEqual((await index.status()).removal, { complete: true });
  assert.deepEqual(await holding(`${WORD}gone`), []);
  assert.deepEqual(await holding(`${WORD}old`), []);

  // With no removal, it goes once it is a day old.
  await index.put({ id: "kept", markdown: `${WORD}newer` });
  await index.put({ id: "kept", markdown: "the newest text about bridges" });
  await looks();
  assert.ok((await holding(`${WORD}newer`)).length > 0, "it waits");
  t.mock.timers.tick(24 * 60 * 60_000);
  await looks();
  assert.deepEqual(await holding(`${WORD}newer`), []);
  assert.equal((await index.find({ words: "bridges", limit: 50 })).hits.length, 31);
});

test("the copy deletes no object that is not its own, and starts in no place that holds one", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, bucket, copy, open, objects } = await place(t);
  const theirs = ["copy/backups/monday.tar", "copy/their-report.pdf"];
  const others = async () =>
    (await objects()).map(({ name }) => name).filter((name) => theirs.includes(name));
  const put = async () => {
    for (const name of theirs)
      await bucket.client.send(
        new PutObjectCommand({ ...bucket.target(name.slice("copy/".length)), Body: "theirs" }),
      );
  };
  await put();
  await assert.rejects(open(), { code: "store_settings_invalid" });
  assert.deepEqual(await others(), theirs);
  await bucket.client.send(
    new PutObjectCommand({ ...bucket.target("current"), Body: "not a copy" }),
  );
  await assert.rejects(open(), /that GroveIndex did not write/);

  // Put there after the folder's first publish, they stay when the copy lets go of its own files.
  const dir = await tempDir("copy-erase");
  cleanupLast(t, dir);
  const elsewhere = { ...copy, uri: `${copy.uri}/own` };
  const { index, store } = await open(dir, elsewhere);
  t.after(() => index.close());
  // A save is counted until the copy has it, the first one included.
  const held = Promise.withResolvers<void>();
  s3.onPut(async (path) => {
    if (path.endsWith("/current")) await held.promise;
  });
  await index.put(ordinary.slice(0, 3));
  assert.equal(store.copy!.status().lacking, 3);
  s3.onPut(undefined);
  held.resolve();
  assert.ok(await store.copy!.reach());
  assert.equal(store.copy!.status().lacking, 0);
  for (const name of ["own/their-report.pdf", "own/backups/monday.tar"])
    await bucket.client.send(new PutObjectCommand({ ...bucket.target(name), Body: "theirs" }));
  await index.remove(["note-0"]);
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  const left = (await objects()).map(({ name }) => name);
  for (const name of ["copy/own/their-report.pdf", "copy/own/backups/monday.tar"])
    assert.ok(left.includes(name), name);
});

test("an adopt that ended early starts again, and finishes a removal the lost folder had not erased", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { bucket, copy, open, reader, objects } = await place(t);
  const lost = await open();
  await lost.index.put([...ordinary.slice(0, 3), { id: "gone", markdown: `${WORD} gone` }]);
  // The removal is in the copy, and the files that held the document are too: the disk is lost
  // before the erase.
  const { job } = await lost.index.remove(["gone"]);
  // One that met a failed request to the bucket names its job, which is done once the copy has it.
  if (job) await (await lost.index.jobs()).wait(job);
  await lost.index.close();
  const holding = async () =>
    (await objects()).filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name);
  assert.ok((await holding()).length > 0);

  // An adopt killed after its download and before its last record.
  const dir = await tempDir("copy-erase");
  cleanupLast(t, dir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ADOPTING), "");
  assert.ok(await adopt(bucket, dir, { format }));
  // No program opens the folder, with the copy or without.
  await assert.rejects(open(dir), /was not taken over completely/);
  await assert.rejects(reader(dir), { code: "store_settings_invalid", hint: /gidx adopt/ });
  await adoptCopy(dir, copy);
  assert.equal(existsSync(join(dir, ADOPTING)), false);

  const { index } = await open(dir);
  t.after(() => index.close());
  assert.equal((await index.find({ words: "bridges" })).hits.length, 3);
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual(await holding(), []);
  assert.deepEqual(
    (await filesOf(dir)).filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name),
    [],
  );
});

test("a takeover writes nothing again when no removal is open, and erases a removal that reached the tables after the ledger was cut", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, bucket, copy, open, reader, objects, current } = await place(t);
  const tables = async () =>
    (await objects())
      .map(({ name }) => name)
      .filter((name) => /\.lance\/(data|_indices)\//.test(name));
  const holding = async () =>
    (await objects()).filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name);
  const adopted = async () => {
    const dir = await tempDir("copy-erase");
    cleanupLast(t, dir);
    await adoptCopy(dir, copy);
    return dir;
  };
  const found = async (index: LocalIndex) =>
    (await index.find({ words: "bridges" })).hits.map(({ id }) => id).sort();
  const first = await open();
  await first.index.put([
    ...ordinary.slice(0, 3),
    { id: "gone", markdown: `${WORD} gone, about bridges` },
  ]);
  // A close gives the copy one try, and a slow bucket can fail it.
  await until(() => first.store.copy!.reach());
  await first.index.close();
  assert.equal((await current()).erasures, undefined);
  // What the writer before left: an object that `current` does not name, as after a kill between
  // an upload and its swap, and in a folder a queue file that its ledger does not name.
  await bucket.client.send(new PutObjectCommand({ ...bucket.target("queue/stray"), Body: WORD }));
  const again = await tempDir("copy-restored");
  cleanupLast(t, again);
  await mkdir(join(again, "queue"), { recursive: true });
  await writeFile(join(again, "queue", "stray"), WORD);
  await restore(bucket, again, { format });
  assert.deepEqual(await readdir(join(again, "queue")), []);

  // Nothing is left to erase: the folder that takes over writes no table file again.
  const before = await tables();
  const quiet = await open(await adopted());
  // Its first publish has nothing to send, and deletes what the record does not name.
  assert.ok(await quiet.store.copy!.reach());
  assert.equal(
    (await objects()).some(({ name }) => name === "copy/queue/stray"),
    false,
  );
  assert.equal((await quiet.index.finishRemoval()).complete, true);
  await quiet.published();
  assert.deepEqual(await tables(), before);

  // A removal's rows go after a publish has cut the ledger and before it reads the tables, and
  // the disk is lost before the next publish: the copy holds the rows' files, and its
  // ledger no record. `current` has it.
  const publisher = (
    quiet.store.copy as unknown as { copy: { options: { afterCut?: () => Promise<void> } } }
  ).copy;
  // A search of the index shows what the copy holds; this one shows the folder.
  const folder = await reader(quiet.store.dir);
  t.after(() => folder.close());
  let removing: Promise<unknown> | undefined;
  publisher.options.afterCut = async () => {
    publisher.options.afterCut = undefined;
    removing = quiet.index.remove(["gone"]).catch(() => {});
    await until(async () => !(await found(folder)).includes("gone"));
  };
  const held = Promise.withResolvers<void>();
  let swapped = false;
  s3.onPut(async (path) => {
    if (path.endsWith("/current")) swapped = true;
    else if (swapped) await held.promise;
  });
  const saving = quiet.store.copy!.reach().catch(() => {});
  await until(async () => (await current()).erasures?.length === 1);
  assert.ok((await holding()).length > 0);
  const dir = await adopted();
  s3.onPut(undefined);
  held.resolve();
  await Promise.all([saving, removing]);
  await Promise.resolve(quiet.index.close()).catch(() => {});
  const next = await open(dir);
  t.after(() => next.index.close());

  assert.deepEqual(await found(next.index), ["note-0", "note-1", "note-2"]);
  for (let looks = 0; !(await next.index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.deepEqual(await holding(), []);
  assert.deepEqual(
    (await filesOf(dir)).filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name),
    [],
  );
  assert.equal((await current()).erasures, undefined);
});

test("a value that a patch took out is erased by the folder that takes the copy over", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { copy, open, objects, current } = await place(t);
  const first = await open();
  await first.index.put([
    ...ordinary,
    { id: "kept", markdown: "about bridges", fields: { owner: WORD } },
  ]);
  await first.index.patch("kept", { owner: "someone" });
  // A close gives the copy one try, and a slow bucket can fail it.
  await until(() => first.store.copy!.reach());
  await first.index.close();
  // The copy's ledger records it, so the folder that takes over erases this and nothing else.
  assert.equal((await current()).erasures, undefined);
  const dir = await tempDir("copy-erase");
  cleanupLast(t, dir);
  await adoptCopy(dir, copy);
  const { index, published } = await open(dir);
  t.after(() => index.close());
  const holding = async () => {
    await until(published);
    const all = [...(await filesOf(dir)), ...(await objects())];
    return all.filter(({ bytes }) => bytes.includes(WORD)).map(({ name }) => name);
  };
  assert.ok((await holding()).length > 0, "it waits");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 60 * 60_000 });
  for (let i = 0; i < 3; i++) {
    await index.finishRemoval();
    t.mock.timers.tick(121_000);
  }
  assert.deepEqual(await holding(), []);
});

test("a follower goes on after the writer's reset, and answers from the new index", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { copy, open, reader } = await place(t);
  const { index, store, published } = await open();
  t.after(() => index.close());
  await index.put(ordinary.slice(0, 5));
  await until(published);

  const dir = await tempDir("copy-follower");
  cleanupLast(t, dir);
  const ended = Promise.withResolvers<unknown>();
  let following: LocalIndex | undefined;
  const did: string[] = [];
  const follower = await Follower.start(dir, copy, ended.resolve, () => {
    did.push(`reopen at ${follower.applied.etag}`);
    following?.reopen();
  });
  t.after(() => follower.close());
  following = await reader(dir);
  t.after(() => following.close());
  const found = async () => (await following.find({ words: "bridges", limit: 50 })).hits.length;
  assert.equal(await found(), 5);

  await store.reset({ keepVectors: false });
  await index.put(ordinary.slice(0, 2));
  // A publish that began before the reset can fail on the dropped tables: the next one lands.
  await until(published);
  // A search can fail while the tables change; the last failure is shown if it never ends.
  let last: unknown;
  const done = until(async () => (last = await found().catch((error) => error)) === 2, 20_000);
  const outcome = await Promise.race([done.then(() => "follows"), ended.promise]).catch(() => ({
    found: last,
    did,
  }));
  assert.equal(outcome, "follows");
  await index.put(ordinary.slice(2, 3));
  await until(published);
  await until(async () => (await found()) === 3);
});

test("a follower's folder answers as an empty index between the writer's reset and its next save", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { copy, open, reader } = await place(t);
  const { index, store, published } = await open();
  t.after(() => index.close());
  await index.put(ordinary.slice(0, 5));
  await until(published);

  const dir = await tempDir("copy-follower");
  cleanupLast(t, dir);
  const bucket = copyBucket(copy);
  t.after(() => bucket.close());
  const format = FOLDER_FORMAT_VERSION;
  const first = (await follow(bucket, dir, { format }))!;
  const following = await reader(dir);
  t.after(() => following.close());
  const found = async () => (await following.find({ words: "bridges", limit: 50 })).hits.length;
  assert.equal(await found(), 5);
  const rows = (await readdir(dir, { recursive: true })).filter((name) =>
    /\.lance.data./.test(name),
  );

  // The tables are gone from the copy. A search finds none from then on, before the index opens
  // its tables again, and the rows stay for the searches that are reading them.
  await store.reset({ keepVectors: false });
  // A publish that began before the reset can fail on the dropped tables: the next one lands.
  await until(published);
  const between = (await follow(bucket, dir, { format, from: first }))!;
  assert.equal(between.reset, true);
  assert.equal(await found(), 0);
  assert.deepEqual(
    rows.filter((name) => !existsSync(join(dir, name))),
    [],
  );
  following.reopen();
  assert.equal(await found(), 0);

  await index.put(ordinary.slice(0, 2));
  await until(published);
  await follow(bucket, dir, { format, from: between });
  assert.equal(await found(), 2);
});
