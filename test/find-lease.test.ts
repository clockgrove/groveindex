import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GroveIndexError } from "../src/errors.ts";
import { LocalIndex } from "../src/local.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("find reports contention as stale but surfaces a malformed S3 lease", async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const dir = await tempDir("find-lease");
  const index = await LocalIndex.open({
    dir,
    collection: "default",
    store: withServerHttp({
      uri: `s3://${bucket}/index`,
      options: { endpoint, region },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
    }),
    fields: {},
    embedder: new ScriptedEmbedder(),
    source: { list: async () => [], load: async () => assert.fail("empty source") },
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const seed = (Body: string) =>
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: "index/_groveindex/lease.json",
        Body,
      }),
    );
  await seed(JSON.stringify({ holder: randomUUID(), epoch: 1, expiresAt: Date.now() + 60_000 }));
  assert.equal((await index.find({})).fresh, false);
  await seed("{");
  await assert.rejects(index.find({}), (error: unknown) => {
    assert.ok(error instanceof GroveIndexError);
    assert.equal(error.code, "store_locked");
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
});
