import assert from "node:assert/strict";
import { it } from "node:test";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { type IngestInput, IngestLedger } from "../src/ingest-ledger.ts";
import { type IngestClaim, IngestObjects } from "../src/ingest-objects.ts";
import { LanceStore, rowsTableName } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import type { Row } from "../src/store.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

function row(id: string, text: string): Row {
  return {
    key: id,
    tree: "default",
    id,
    uri: `doc:${id}`,
    path: id,
    sha256: text,
    view: "",
    viewKind: "text",
    text,
    fields: {},
    vectors: {},
  };
}

it("folds the tombstone before late updates and publishes a reclaimed item once", {
  timeout: 90000,
}, async (t) => {
  const { bucket, endpoint, region, credentials, puts } = await startConditionalS3(t);
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/index`;
  const embedders = [{ id: "text", revision: "1", dimension: 2 }];
  const store = await LanceStore.open(uri, { remote: true, storageOptions, embedders, fields: {} });
  t.after(() => store.close());
  const ledger = new IngestLedger(store);
  let now = 1000;
  function open() {
    const objects = new IngestObjects(uri, storageOptions, () => now);
    t.after(() => objects.destroy());
    return objects;
  }
  const first = open();
  const second = open();
  const reader = open();
  const { client, target } = s3Root(uri, storageOptions);
  t.after(() => client.destroy());
  async function publication() {
    const { Body } = await client.send(new GetObjectCommand(target("_groveindex/checkpoint.json")));
    const { pending, versions } = JSON.parse(await Body!.transformToString());
    assert.equal(pending, undefined);
    const rows = versions[rowsTableName(embedders, {})];
    assert.ok(rows.batchId);
    assert.equal(rows.batchId, versions.ingest.batchId);
    return rows;
  }
  const indexed = async () =>
    (await store.query({ limit: 10 })).map(({ row }) => [row.id, row.text]);
  const applied: number[] = [];
  async function finish(claim: IngestClaim, sequences: number[]) {
    const results = new Map<number, string>();
    for (const sequence of sequences) {
      const bytes = await reader.result(String(sequence), claim.token);
      assert.ok(bytes);
      results.set(sequence, bytes.toString());
    }
    await ledger.transition(sequences, () => ({ state: "embedded" }));
    await ledger.fold(sequences, async (items) => {
      for (const item of items) {
        applied.push(item.sequence);
        if (item.operation === "remove") await store.remove([item.id]);
        else await store.upsert([row(item.id, results.get(item.sequence)!)]);
      }
    });
  }

  await store.upsert([row("a", "original")]);
  assert.deepEqual(await indexed(), [["a", "original"]]);
  const input: IngestInput = {
    job: "job",
    collection: "default",
    id: "a",
    operation: "put",
    format: "1",
    embedder: "text@1",
  };
  const batch = await ledger.enqueue([
    input,
    input,
    { ...input, operation: "remove" },
    { ...input, id: "b" },
  ]);
  const [one, two, remove, retry] = batch.map((item) => item.sequence);
  assert.ok(one && two && remove && retry);
  const before = puts.length;
  const updates = await first.acquire("updates", 100);
  const tombstone = await second.acquire("remove", 100);
  const abandoned = await first.acquire("other", 100);
  assert.ok(updates && tombstone && abandoned);
  assert.ok(await first.stage(String(one), updates.token, Buffer.from("one")));
  assert.ok(await second.stage(String(remove), tombstone.token, Buffer.from("remove")));
  assert.ok(puts.slice(before).every(({ key }) => key.startsWith("index/ingest/")));
  await finish(tombstone, [remove]);
  const removed = await publication();
  assert.deepEqual(await indexed(), []);
  assert.ok(await first.stage(String(two), updates.token, Buffer.from("two")));
  await finish(updates, [one, two]);
  assert.deepEqual(await indexed(), []);

  assert.equal(await second.acquire("other", 100), undefined);
  now = abandoned.expiresAt;
  assert.deepEqual(
    (await ledger.read([retry])).map((item) => item.state),
    ["queued"],
  );
  const start = puts.length;
  const replacement = await second.acquire("other", 100);
  assert.ok(replacement);
  assert.notEqual(replacement.token, abandoned.token);
  assert.ok(await second.stage(String(retry), replacement.token, Buffer.from("recovered")));
  assert.equal(await second.stage(String(retry), replacement.token, Buffer.from("changed")), false);
  assert.ok(puts.slice(start).every(({ key }) => key.startsWith("index/ingest/")));
  await finish(replacement, [retry]);
  const recovered = await publication();
  assert.equal(recovered.version, removed.version + 1);
  await finish(replacement, [retry]);
  assert.deepEqual(await publication(), recovered);
  assert.deepEqual(applied, [remove, retry]);
  assert.deepEqual(await indexed(), [["b", "recovered"]]);
  assert.deepEqual(
    (await ledger.read()).map((item) => item.state),
    ["superseded", "superseded", "committed", "committed"],
  );
});
