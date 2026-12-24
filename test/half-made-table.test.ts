import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { until } from "./helpers/until.ts";

async function onBucket(t: TestContext) {
  const s3 = await startConditionalS3(t);
  const { bucket, endpoint, region, credentials } = s3;
  const dir = await tempDir("half-made");
  t.after(() => cleanup(dir));
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const open = async () => {
    const index = await LocalIndex.open({
      dir,
      collection: "notes",
      fields: {},
      embedder: new ScriptedEmbedder(),
      store: withServerHttp({
        uri: `s3://${bucket}/index`,
        options: { endpoint, region },
        env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
        credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
      }) as LocalIndexOptions["store"],
    });
    t.after(() => index.close());
    return index;
  };
  const drop = async (part: RegExp) => {
    const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
    const Objects = Contents.filter(({ Key }) => part.test(Key!)).map(({ Key }) => ({ Key }));
    assert.ok(Objects.length);
    await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects } }));
  };
  return { s3, open, drop };
}

const found = async (index: LocalIndex) =>
  (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();

for (const table of ["index_format", "vectors", "embedders", "rows_", "sources_"])
  test(`a writer killed before the first version of ${table} blocks no later one`, async (t) => {
    const { s3, open, drop } = await onBucket(t);
    const held = Promise.withResolvers<void>();
    let killed = false;
    s3.onPut((key) => {
      if (killed || !key.includes(`/${table}`) || !key.includes("/_versions/")) return;
      held.resolve();
      // It never arrives, as when its writer is gone.
      return new Promise(() => {});
    });
    (await open()).put({ id: "a", markdown: "A lantern." }).catch(() => {});
    await held.promise;
    killed = true;
    await drop(/lease\.json$/);
    const next = await open();
    // The first document may be found already, and nothing is damaged.
    await found(next);
    await next.put({ id: "b", markdown: "Another lantern." });
    assert.deepEqual(await found(next), ["a", "b"]);
  });

test("a search beside the first write to a bucket finds no damage", async (t) => {
  const { s3, open } = await onBucket(t);
  s3.onPut(
    (key) => key.includes("/_versions/") && new Promise((resolve) => setTimeout(resolve, 100)),
  );
  const reader = await open();
  const writer = await open();
  let writing = true;
  const reading = (async () => {
    while (writing) await found(reader);
  })();
  await writer.put({ id: "a", markdown: "A lantern." }).finally(() => (writing = false));
  await reading;
  assert.deepEqual(await found(reader), ["a"]);
});

test("a bucket's table with rows and no version is damaged", async (t) => {
  const { open, drop } = await onBucket(t);
  await (await open()).put({ id: "a", markdown: "A lantern." });
  await drop(/\/rows_[^/]*\/_versions\//);
  await assert.rejects(found(await open()), { code: "store_corrupt" });
});

test("a folder's table without its first version is none, and with rows it is damaged", async (t) => {
  const dir = await tempDir("half-made");
  t.after(() => cleanup(dir));
  const open = async () => {
    const options = { dir, collection: "notes", fields: {}, embedder: new ScriptedEmbedder() };
    const index = await LocalIndex.open(options);
    t.after(() => index.close());
    return index;
  };
  await (await open()).put({ id: "a", markdown: "A lantern." });
  // What a kill, or a read in that moment, finds of a table that is being made.
  const folder = join(dir, "vectors.lance");
  await rm(folder, { recursive: true, force: true });
  await mkdir(join(folder, "_versions"), { recursive: true });
  const next = await open();
  assert.deepEqual(await found(next), ["a"]);
  const { job } = await next.submit({ documents: [{ id: "b", markdown: "Another lantern." }] });
  await until(async () => (await next.job(job)).outcome === "committed");
  assert.deepEqual(await found(next), ["a", "b"]);

  const rows = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  for (const file of await readdir(join(dir, rows, "_versions")))
    await rm(join(dir, rows, "_versions", file));
  await assert.rejects(found(await open()), { code: "store_corrupt" });
  // The same without its rows: the folder has had this table, and no reset dropped it.
  await rm(join(dir, rows, "data"), { recursive: true });
  await assert.rejects(found(await open()), { code: "store_corrupt" });
});
