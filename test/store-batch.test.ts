import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { Embedder } from "../src/embedder.ts";
import { startOver } from "../src/find.ts";
import { embedderKey, embedderRecord, refreshTree, VECTOR_TAG } from "../src/indexer.ts";
import { builtTableName, LanceStore, rowsTableName, sourcesTableName } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { PUSH_ORIGIN, sha256Hex } from "../src/source.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function setup(t: TestContext, embedder: Embedder) {
  const { bucket, endpoint, region, credentials, collide } = await startConditionalS3(t);
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/index`;
  const { client, target } = s3Root(uri, storageOptions);
  t.after(() => client.destroy());
  const embedders = [embedder];
  async function open() {
    const store = await LanceStore.open(uri, {
      remote: true,
      storageOptions,
      embedders,
      fields: {},
    });
    t.after(() => store.close());
    return store;
  }
  async function checkpoint() {
    const { Body } = await client.send(new GetObjectCommand(target("_groveindex/checkpoint.json")));
    return JSON.parse(await Body!.transformToString());
  }
  // Pair the first renewal after the selected commit with a competing lease replacement.
  async function interrupt(table: string, version: number, write: () => Promise<unknown>) {
    let committed = false;
    let replacement: Promise<unknown> | undefined;
    collide((key) => {
      if (key.includes(`/commits/${table}/${version}/`)) committed = true;
      if (!committed || !key.endsWith("/lease.json")) return false;
      replacement ??= client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch: 2, expiresAt: 0 }),
        }),
        { abortSignal: AbortSignal.timeout(5000) },
      );
      return true;
    });
    await assert.rejects(write(), { code: "store_locked" });
    await replacement;
    const { pending, versions } = await checkpoint();
    assert.equal(versions[table].batchId, pending.batchId);
    return pending;
  }
  return { open, checkpoint, interrupt };
}

it("put recovers rows and sources before another origin can claim the path", {
  timeout: 90000,
}, async (t) => {
  const embedder = new ScriptedEmbedder(8);
  const rows = rowsTableName([embedder], {});
  const sources = sourcesTableName([embedder], {});
  const f = await setup(t, embedder);
  const dir = await tempDir("batch");
  const index = await LocalIndex.open({ dir, embedder, store: await f.open(), fields: {} });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const pending = await f.interrupt(rows, 2, () => index.put({ id: "a", markdown: "word" }));
  assert.ok(pending.tables.includes(sources));
  const store = await f.open();
  assert.deepEqual(await store.sources("default"), []);
  assert.deepEqual(
    (await store.query({ limit: 1 })).map((h) => h.row.id),
    ["a"],
  );
  await assert.rejects(
    refreshTree({
      store,
      tree: "default",
      fields: {},
      embedders: [embedder],
      source: {
        origin: "other",
        list: async () => [{ id: "a", path: "a", uri: "doc:a", version: "2", text: "different" }],
        load: async () => ({ bytes: Uint8Array.of(1), views: [] }),
      },
    }),
    { code: "invalid_input", details: { id: "a", origin: PUSH_ORIGIN, by: "other" } },
  );
  const repaired = await f.checkpoint();
  assert.equal(repaired.pending, undefined);
  assert.equal(repaired.versions[sources].batchId, pending.batchId);
  assert.deepEqual(
    (await store.sources("default")).map((s) => [s.path, s.origin]),
    [["a", PUSH_ORIGIN]],
  );
  assert.equal((await store.query({ limit: 1 }))[0]?.row.text, "word");

  const successor = await LocalIndex.open({ dir, embedder, store, fields: {} });
  t.after(() => successor.close());
  assert.deepEqual(await successor.remove("a"), { removed: 1 });
  const removed = await f.checkpoint();
  assert.notEqual(removed.versions[sources].batchId, pending.batchId);
  assert.equal(removed.versions[rows].batchId, removed.versions[sources].batchId);
  assert.deepEqual(await store.sources("default"), []);
  assert.deepEqual(await store.query({ limit: 1 }), []);
});

it("startOver selects the reset scope from the recovered embedder ledger", {
  timeout: 45000,
}, async (t) => {
  const embedder = new ScriptedEmbedder(8);
  const current = embedderRecord(embedder);
  const f = await setup(t, embedder);
  const writer = await f.open();
  await writer.recordBuiltFrom("other", { head: "saved", at: "then" });
  await writer.recordEmbedders([current]);
  const before = await f.checkpoint();
  await f.interrupt("embedders", before.versions.embedders.version + 1, () =>
    writer.recordEmbedders([{ ...current, revision: "different" }]),
  );
  const store = await f.open();
  assert.deepEqual(await store.embedders(), []);
  await startOver(store, [embedder], "t", "removed");
  assert.equal(await store.builtFrom("other"), undefined);
  assert.deepEqual(await store.embedders(), [current]);
  const { versions } = await f.checkpoint();
  assert.equal(versions[builtTableName([embedder], {})].batchId, versions.embedders.batchId);
});

for (const segmented of [false, true]) {
  it(`job completion recovers cached vectors with the ${segmented ? "segment record" : "job deletion"}`, {
    timeout: 45000,
  }, async (t) => {
    const embedder: Embedder = {
      id: "jobs",
      revision: "1",
      dimension: 2,
      inputs: ["text", "video"],
      embedTexts: async (texts) => texts.map(() => Float32Array.of(1, 0)),
      jobs: {
        inputs: ["video"],
        pollIntervalMs: 0,
        timeoutMs: 1000,
        submit: async () => "job",
        poll: async () => ({
          status: "ready",
          segments: [{ vector: Float32Array.of(0, 1), ...(segmented && { startS: 0, endS: 2 }) }],
        }),
      },
    };
    const f = await setup(t, embedder);
    const writer = await f.open();
    const bytes = Uint8Array.of(1);
    const key = { sha256: sha256Hex(bytes), view: VECTOR_TAG.video };
    const ek = embedderKey(embedder);
    const pending = await f.interrupt("vectors", 2, () =>
      refreshTree({
        store: writer,
        tree: "t",
        fields: {},
        embedders: [embedder],
        source: {
          list: async () => [{ id: "a", path: "a", uri: "doc:a", version: "1" }],
          load: async () => ({ bytes, views: [{ kind: "video", view: "clip", video: bytes }] }),
        },
      }),
    );
    assert.deepEqual(pending.tables, ["vectors", "jobs"]);
    const store = await f.open();
    assert.deepEqual(await store.jobs(ek, [key]), [{ ...key, job: "job" }]);
    await store.batch(async () => {});
    const { versions } = await f.checkpoint();
    assert.equal(versions.jobs.batchId, pending.batchId);
    assert.equal(versions.vectors.batchId, pending.batchId);
    const cached = segmented ? { ...key, view: key.view + "#s0" } : key;
    assert.deepEqual(await store.cachedVectors(ek, [cached]), [
      { ...cached, vec: Float32Array.of(0, 1) },
    ]);
    assert.deepEqual(
      await store.jobs(ek, [key]),
      segmented ? [{ ...key, job: "job", segments: [{ startS: 0, endS: 2 }] }] : [],
    );
  });
}
