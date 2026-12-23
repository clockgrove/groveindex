import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import type { Table } from "@lancedb/lancedb";
import { targetFromEnv } from "../bench/remote.ts";
import { normalize } from "../src/embedder.ts";
import { LanceStore } from "../src/lance-store.ts";
import type { LocalIndex, LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { FilterTerm } from "../src/store.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const WORD = "zebrafishpassphrase";

/** A real bucket answers each of the many requests of these tests more slowly. */
const timeout = process.env.BENCH_REMOTE_BUCKET ? 3_600_000 : 600_000;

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

/** Every file or object of a store: its name and its bytes. */
type Everything = () => Promise<{ name: string; bytes: Buffer }[]>;

async function place(t: TestContext, kind: string) {
  const dir = await tempDir("canary");
  let store: LocalIndexOptions["store"] = { dir };
  let everything: Everything = async () => {
    const found = [];
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      // The job queue takes and drops the lock meanwhile. It holds the number of a process.
      if (!entry.isFile() || entry.name === "write.lock") continue;
      const name = join(entry.parentPath, entry.name);
      found.push({ name, bytes: await readFile(name) });
    }
    return found;
  };
  if (kind === "a bucket") {
    // The remote-store workflow names a real bucket, and empties the prefix after.
    const remote = process.env.BENCH_REMOTE_BUCKET ? targetFromEnv(process.env) : undefined;
    const { bucket, endpoint, region, credentials } = remote
      ? {
          bucket: remote.bucket,
          endpoint: remote.endpoint!,
          region: remote.region!,
          credentials: {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
          },
        }
      : await startConditionalS3(t);
    const Prefix = `${remote?.prefix ?? "index"}/${randomUUID()}/`;
    store = withServerHttp({
      uri: `s3://${bucket}/${Prefix.slice(0, -1)}`,
      options: { endpoint, region },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    });
    const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
    t.after(() => client.destroy());
    everything = async () => {
      const found = [];
      let ContinuationToken: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix, ContinuationToken }),
        );
        for (const { Key } of page.Contents ?? []) {
          const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
          found.push({ name: Key!, bytes: Buffer.from(await Body!.transformToByteArray()) });
        }
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken);
      return found;
    };
  }
  const index = (await openIndex({
    backend: "local",
    dir,
    store,
    collection: "notes",
    embedder,
    fields: { owner: "string" },
  })) as LocalIndex;
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return { index, everything };
}

/** The forms bytes can take in a file: as they are, and in base64 at each of its three offsets. */
function forms(bytes: Buffer): Buffer[] {
  const encoded = [0, 1, 2].map((skip) => {
    const whole = bytes.subarray(skip, skip + Math.floor((bytes.length - skip) / 3) * 3);
    return Buffer.from(whole.toString("base64"));
  });
  return [bytes, ...encoded];
}

/** The names of the files that hold any of these texts, or a part of any of these vectors. */
async function holding(everything: Everything, texts: string[], vectors: Float32Array[]) {
  const wanted = [
    ...texts.flatMap((text) => forms(Buffer.from(text))),
    ...vectors.flatMap((v) => {
      const bytes = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      return forms(bytes.subarray(0, 32));
    }),
  ];
  return (await everything())
    .filter(({ bytes }) => wanted.some((form) => bytes.includes(form)))
    .map(({ name }) => name);
}

const notes = (length: number) =>
  Array.from({ length }, (_, i) => ({
    id: `note-${i}`,
    markdown: `an ordinary note ${i} about bridges`,
    fields: { owner: "ordinary" },
  }));
const ordinary = notes(30);

/** Whether the vectors have an index, which holds copies of them. */
async function indexed(index: LocalIndex) {
  const { store } = index as unknown as {
    store: { layout: { rowsName: string }; table(name: string, mode: string): Promise<Table> };
  };
  const table = await store.table(store.layout.rowsName, "read");
  return (await table.listIndices()).some(({ indexType }) => indexType === "IvfFlat");
}

for (const kind of ["a folder", "a bucket"]) {
  test(`a removal in ${kind} completes by itself once no search can be reading`, {
    timeout,
  }, async (t) => {
    const { index, everything } = await place(t, kind);
    await index.put([...ordinary, { id: "gone", markdown: WORD }]);
    const { at } = await index.remove("gone");
    const waiting = await index.finishRemoval();
    assert.equal(waiting.complete, false);
    assert.ok(waiting.since! <= at);
    assert.ok((await holding(everything, [WORD], [])).length > 0, "a search could still read it");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let looks = 0;
    for (; !(await index.finishRemoval()).complete; looks++) {
      assert.ok(looks < 2, "two steps");
      t.mock.timers.tick(121_000);
    }
    assert.ok(looks > 0);
    assert.deepEqual(await holding(everything, [WORD], []), []);
    assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
    // The caller can ask for the ids that are left, or for some of them.
    const ids = async (filter?: FilterTerm[]) =>
      (await index.list({ limit: 1000, ...(filter && { filter }) })).documents.map((d) => d.id);
    assert.equal((await ids()).length, 30);
    assert.deepEqual(await ids([{ field: "id", op: "in", value: ["gone", "note-3"] }]), ["note-3"]);
  });

  for (const by of ["all", "a filter"])
    test(`a document removed by ${by} while it waits in the queue leaves no copy in ${kind}`, {
      timeout,
    }, async (t) => {
      const { index, everything } = await place(t, kind);
      const jobs = await index.jobs();
      const { job } = await index.submit({ documents: [{ id: "first", markdown: "bridges" }] });
      await jobs.wait(job);
      await index.remove("first");
      await index.finishRemoval({ now: true });
      const waiting = await index.submit({
        documents: { id: "late", markdown: WORD, fields: { owner: `${WORD}-owner` } },
      });
      await index.controlJob(waiting.job, "pause");
      assert.ok((await holding(everything, [WORD], [])).length > 0);
      // No search would find it, so nothing is removed from the index, and copies are left.
      const { removed, queued, at } = await index.remove(
        by === "all"
          ? { all: true }
          : { filter: [{ field: "owner", op: "=", value: `${WORD}-owner` }] },
      );
      assert.deepEqual([removed, queued], [0, 1]);
      const { removal } = await index.status();
      assert.equal(removal?.complete, false);
      assert.ok(removal.since! <= at);
      assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
      assert.deepEqual(await holding(everything, [WORD], []), []);
      await index.controlJob(waiting.job, "resume");
      assert.deepEqual((await jobs.wait(waiting.job)).superseded, 1);
    });

  test(`removed documents and collections leave no copy in ${kind}`, {
    timeout,
  }, async (t) => {
    const { index, everything } = await place(t, kind);
    const texts = [`${WORD}one`, `${WORD}two`, `${WORD}three`, `${WORD}four`];
    const vectors = await embedder.embedTexts(texts);
    const planted = texts.map((markdown, i) => ({
      id: `${WORD}-id-${i}`,
      markdown,
      fields: { owner: `${WORD}-owner-${i}` },
    }));
    await index.put([...ordinary, ...planted.slice(0, 2)]);
    // The third and fourth go through the queue, whose own files hold them too.
    for (const documents of planted.slice(2)) {
      const { job } = await index.submit({ documents });
      await (await index.jobs()).wait(job);
    }
    assert.equal((await index.find({ words: texts[2] })).hits[0]?.id, `${WORD}-id-2`);
    for (const text of texts)
      assert.ok((await holding(everything, [text], [])).length > 0, `${text} was stored`);
    for (const vector of vectors)
      assert.ok((await holding(everything, [], [vector])).length > 0, "its vector was stored");
    assert.deepEqual((await index.status()).removal, { complete: true });

    // One is replaced, the others are removed, by id and by filter.
    await index.put({ id: `${WORD}-id-0`, markdown: "a plain replacement" });
    const { removed, at } = await index.remove([`${WORD}-id-0`, `${WORD}-id-1`, `${WORD}-id-2`]);
    assert.equal(removed, 3);
    const owner = { field: "owner", op: "=" as const, value: `${WORD}-owner-3` };
    assert.equal((await index.remove({ filter: [owner] })).removed, 1);
    const { removal } = await index.status();
    assert.equal(removal?.complete, false);
    assert.ok(removal.since! <= at);

    assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
    assert.deepEqual((await index.status()).removal, { complete: true });
    assert.deepEqual(await holding(everything, [WORD], vectors), []);
    assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
    assert.equal((await index.status()).documents, 30);

    // The whole collection goes, with a document that a paused job has yet to index.
    const text = `${WORD}five`;
    const [vector] = await embedder.embedTexts([text]);
    await index.put({ id: `${WORD}-id`, markdown: text });
    const { job } = await index.submit({ documents: { id: `${WORD}-late`, markdown: text } });
    await index.controlJob(job, "pause");
    assert.equal((await index.remove({ all: true })).removed, 31);
    await index.finishRemoval({ now: true });
    assert.deepEqual(await holding(everything, [WORD, "bridges"], [vector!]), []);
    const { documents, ...rest } = await index.status();
    assert.deepEqual([documents, rest.removal], [0, { complete: true }]);
    await index.put({ id: "new", markdown: "a new bridge" });
    assert.equal((await index.find({ words: "bridge" })).hits[0]?.id, "new");
  });
}

for (const kind of ["a folder", "a bucket"])
  test(`a field value that a patch replaced in ${kind} goes with the next removal`, {
    timeout,
  }, async (t) => {
    const { index, everything } = await place(t, kind);
    // Enough for a bucket to index the keys. A patch then writes its columns alone.
    await index.put([
      ...notes(1000),
      { id: "kept", markdown: "a kept bridge", fields: { owner: WORD } },
    ]);
    const store = (index as unknown as { store: LanceStore }).store;
    const files = async () => {
      const table = (await store["table"](store["layout"].rowsName, "read"))!;
      return (await table.stats()).fragmentStats.numFragments;
    };
    // The document that goes is in another file, and stays there: a larger table merges none.
    t.mock.method(store, "optimize", async () => {});
    await index.put({ id: "gone", markdown: "a bridge that goes" });
    const before = await files();
    assert.equal((await index.patch("kept", { owner: "someone" })).patched, 1);
    assert.equal(await files(), before);
    assert.ok((await holding(everything, [WORD], [])).length > 0);
    await index.remove("gone");
    assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
    assert.deepEqual(await holding(everything, [WORD], []), []);
    const owner = { field: "owner", op: "=" as const, value: "someone" };
    const { hits } = await index.find({ words: "bridge", filter: [owner] });
    assert.deepEqual(
      hits.map(({ id }) => id),
      ["kept"],
    );
  });

test("documents removed from a small collection in a bucket leave no copy in its vector index", {
  timeout,
}, async (t) => {
  const { index, everything } = await place(t, "a bucket");
  const texts = [`${WORD}one`, `${WORD}two`];
  const vectors = await embedder.embedTexts(texts);
  await index.put([...notes(300), ...texts.map((markdown, i) => ({ id: `gone-${i}`, markdown }))]);
  assert.ok(await indexed(index));
  assert.ok((await holding(everything, [], vectors)).some((name) => name.includes("/_indices/")));
  // Fails before the vector index is built again, once.
  const store = LanceStore.prototype as unknown as { rework(t: Table, step: object): unknown };
  const { rework } = store;
  const failing = t.mock.method(store, "rework", function (this: unknown, table, step, ...rest) {
    if ("column" in step && String(step.column).startsWith("vec_")) throw new Error("interrupted");
    return Reflect.apply(rework, this, [table, step, ...rest]);
  } as typeof rework);
  assert.equal((await index.remove("gone-0")).removed, 1);
  await assert.rejects(index.finishRemoval({ now: true }), /interrupted/);
  failing.mock.restore();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(everything, texts.slice(0, 1), vectors.slice(0, 1)), []);
  const nearest = async (query: string) =>
    (await index.find({ words: query, mode: "vector", limit: 1 })).hits[0]?.id;
  assert.equal(await nearest(texts[1]!), "gone-1");

  // Down to a handful of documents, and to none.
  const most = notes(300).map(({ id }) => id);
  assert.equal((await index.remove([...most.slice(5), "gone-1"])).removed, 296);
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(everything, texts, vectors), []);
  assert.equal(await nearest(notes(5)[3]!.markdown), "note-3");
  const [last] = await embedder.embedTexts([notes(5)[3]!.markdown]);
  assert.ok((await holding(everything, [], [last!])).length > 0);
  assert.equal((await index.remove({ all: true })).removed, 5);
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(everything, ["bridges"], [last!]), []);
  await index.put({ id: "new", markdown: "a new bridge" });
  assert.equal(await nearest("a new bridge"), "new");
});

for (const kind of ["a folder", "a bucket"]) {
  test(`a removal in ${kind} that fails part way leaves the write done, and goes on later`, {
    timeout,
  }, async (t) => {
    const { index, everything } = await place(t, kind);
    await index.put([...ordinary, { id: "gone", markdown: WORD }]);
    // Fails once the files are written again, and before the indexes are.
    const store = LanceStore.prototype as unknown as { rework(t: Table, step: object): unknown };
    const rework = store.rework;
    const failing = t.mock.method(store, "rework", function (this: unknown, table, step, ...rest) {
      if ("index" in step) throw new Error("interrupted");
      return Reflect.apply(rework, this, [table, step, ...rest]);
    } as typeof rework);
    assert.equal((await index.remove("gone")).removed, 1);
    await assert.rejects(index.finishRemoval({ now: true }), /interrupted/);
    assert.equal((await index.status()).removal?.complete, false);
    assert.equal((await index.status()).documents, 30);
    failing.mock.restore();
    // A writer whose step failed gives its lease up only by letting it run out.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
    assert.deepEqual(await holding(everything, [WORD], []), []);
    assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
  });
}
