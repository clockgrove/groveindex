import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { S3ServiceException } from "@aws-sdk/client-s3";
import { IngestObjects } from "../src/ingest-objects.ts";
import { LanceStore } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import { LocalIndex } from "../src/local.ts";
import { putS3Object, readS3Object } from "../src/s3-request.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function bucket(t: TestContext) {
  const s3 = await startConditionalS3(t);
  const uri = `s3://${s3.bucket}/index`;
  const options = {
    endpoint: s3.endpoint,
    region: s3.region,
    allow_http: "true",
    aws_access_key_id: s3.credentials.accessKeyId,
    aws_secret_access_key: s3.credentials.secretAccessKey,
  };
  const root = s3Root(uri, options);
  t.after(() => root.client.destroy());
  const read = async (key: string) => (await readS3Object(root, key, 1024)).bytes.toString();
  return { s3, uri, options, root, read };
}

const refused = (error: unknown) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412;

test("a read whose connection drops is sent again, and one that keeps failing has a code", async (t) => {
  const { s3, root, read } = await bucket(t);
  await putS3Object(root, "a", "text");
  for (const when of ["before", "after"] as const) {
    s3.drop("GET", "/a", when, 2);
    assert.equal(await read("a"), "text");
  }
  s3.drop("GET", "/a", "before", 3);
  await assert.rejects(read("a"), { code: "unavailable" });
});

test("a write whose connection drops is settled by reading the object back", async (t) => {
  const { s3, root, read } = await bucket(t);
  s3.drop("PUT", "/a", "after");
  const first = await putS3Object(root, "a", "one");
  assert.ok(first);
  assert.equal(s3.puts.length, 0, "a write that landed is not sent again");

  s3.drop("PUT", "/a", "before");
  const second = await putS3Object(root, "a", "two", { match: first });
  assert.ok(second);
  assert.equal(await read("a"), "two");

  // Another writer's object is never replaced.
  s3.drop("PUT", "/a", "before");
  await assert.rejects(putS3Object(root, "a", "three", { match: first }), refused);
  s3.drop("PUT", "/a", "before");
  await assert.rejects(putS3Object(root, "a", "three"), refused);
  assert.equal(await read("a"), "two");

  s3.drop("PUT", "/a", "before", 2);
  await assert.rejects(putS3Object(root, "a", "three", { match: second }), { code: "unavailable" });
  s3.drop("PUT", "/a", "before");
  const lost = () => {
    throw new Error("no longer the writer");
  };
  await assert.rejects(
    putS3Object(root, "a", "three", { match: second, check: lost }),
    /no longer the writer/,
  );
  assert.equal(await read("a"), "two");
});

test("the ingest queue's objects survive dropped connections", async (t) => {
  const { s3, uri, options } = await bucket(t);
  const objects = new IngestObjects(uri, options);
  t.after(() => objects.destroy());
  s3.drop("PUT", "", "after");
  const claim = await objects.acquire("shard", 60_000);
  assert.ok(claim);
  assert.equal(await objects.acquire("shard", 60_000), undefined);
  s3.drop("PUT", "", "after");
  assert.ok(await objects.renew(claim, 60_000));
  const token = randomUUID();
  await objects.stage("item", token, Buffer.from("result"));
  s3.drop("HEAD", "", "before");
  assert.equal(await objects.staged("item", token), 6);
  await objects.save("job", Buffer.from("job"));
  s3.drop("DELETE", "", "after");
  await objects.drop("job");
  assert.equal(await objects.load("job"), undefined);
});

test("a put succeeds when a lease or checkpoint request drops", async (t) => {
  const { s3, uri, options } = await bucket(t);
  const dir = await tempDir("s3-dropped");
  const embedder = new ScriptedEmbedder(8);
  const store = await LanceStore.open(uri, {
    remote: true,
    storageOptions: options,
    fields: {},
    embedders: [embedder],
  });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const cuts = [
    ["PUT", "lease.json", "after"],
    ["PUT", "checkpoint.json", "after"],
    ["PUT", "checkpoint.json", "before"],
    ["GET", "checkpoint.json", "before"],
  ] as const;
  for (const [i, [method, key, when]] of cuts.entries()) {
    s3.drop(method, key, when);
    const { written } = await index.put({ id: String(i), markdown: "word" });
    assert.deepEqual(written, [String(i)]);
  }
  assert.equal((await index.find({ words: "word", limit: 10 })).hits.length, cuts.length);
});
