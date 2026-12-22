import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { GroveIndexClient } from "../src/client.ts";
import { LanceStore } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("a write that loses the lease after its first batch says so, and sending it again finishes it", async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const uri = `s3://${bucket}/index`;
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const embedder = new ScriptedEmbedder(8);
  const store = await LanceStore.open(uri, {
    remote: true,
    storageOptions,
    fields: {},
    embedders: [embedder],
  });
  const dir = await tempDir("lost-lease");
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  const server = await startServer({ indexes: [index], keys, listen: false });
  const { client: s3, target } = s3Root(uri, storageOptions);
  t.after(async () => {
    s3.destroy();
    index.close();
    await cleanup(dir);
  });
  let sent = 0;
  const client = new GroveIndexClient({
    url: "http://index.internal",
    key: bearer,
    fetch: (input, init) => {
      sent++;
      return server.fetch(new Request(input, init));
    },
  });
  // Two batches of a removal, which holds 256 documents each.
  const ids = Array.from({ length: 300 }, (_, i) => `note-${i}`);
  await index.put(ids.map((id) => ({ id, markdown: "word" })));

  // Another server takes the lease once the first batch is saved.
  const removeSources = store.removeSources.bind(store);
  const batch = store.batch.bind(store);
  let removing = false;
  let saved = 0;
  store.removeSources = async (...args) => {
    removing = true;
    await removeSources(...args);
  };
  store.batch = async (work) => {
    await batch(work);
    if (removing && ++saved === 1) {
      await s3.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch: 99, expiresAt: 0 }),
        }),
      );
    }
  };
  await assert.rejects(client.remove(ids), { code: "unavailable" });
  assert.equal(sent, 1, "the client does not send it again by itself");
  const left = (await store.sources("default")).length;
  assert.ok(left > 0 && left < ids.length, `${left} left`);

  assert.deepEqual(await client.remove(ids), { removed: left });
  assert.deepEqual(await store.sources("default"), []);
  assert.deepEqual(await store.query({ limit: 1 }), []);
  await server.close();
});
