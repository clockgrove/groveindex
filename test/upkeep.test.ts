import assert from "node:assert/strict";
import { it } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore } from "../src/lance-store.ts";
import { openStore, withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("does not merge a large table's files again at each small write", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("upkeep");
  const embedders = [{ id: "words", revision: "1", dimension: 4 }];
  const store = await LanceStore.open(dir, { embedders, fields: {} });
  t.after(async () => {
    store.close();
    await cleanup(dir);
  });
  const record = (sequence: number) => ({
    ...{ sequence, job: "j", collection: "c", id: `d${sequence}`, operation: "put", format: "f" },
    ...{ embedder: "e", sha256: null, state: "committed", attempts: 1, retryAt: 0, createdAt: 0 },
    ...{ stagedBytes: 0, open: 0, error: null, details: null },
  });
  // More merged files than the small ones a table may gather.
  let count = 0;
  while (count < 36 * 8192)
    await store.putIngest(Array.from({ length: 8192 }, () => record(count++)));
  const db = await connect(dir);
  const table = await db.openTable("ingest");
  t.after(() => {
    table.close();
    db.close();
  });
  const files = async () => {
    await table.checkoutLatest();
    return (await table.stats()).fragmentStats.numFragments;
  };
  const [versions, before] = [await table.version(), await files()];
  assert.ok(before > 32);
  for (let n = 1; n <= 5; n++) {
    await store.putIngest([record(count++)]);
    assert.equal(await files(), before + n);
  }
  assert.equal((await table.version()) - versions, 5, "each write adds its rows and nothing else");
  // What came since is still merged once enough has.
  let most = 0;
  for (let n = 0; n < 40; n++) {
    await store.putIngest([record(count++)]);
    most = Math.max(most, await files());
  }
  assert.ok((await files()) < most);
  assert.equal(await table.countRows(), count);
});

it("brings a bucket's indexes up to date in small steps, and seldom builds a vector index again", {
  timeout: 300_000,
}, async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const embedder = new ScriptedEmbedder(8);
  const store = (await openStore(
    withServerHttp({
      uri: `s3://${bucket}/index`,
      options: { endpoint, region },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
    }),
    { embedder, fields: {} },
  )) as LanceStore;
  let count = 0;
  const add = async (n: number) => {
    const texts = Array.from({ length: n }, () => `note ${count++}`);
    const vectors = await embedder.embedTexts(texts);
    await store.upsert(
      texts.map((text, i) => ({
        ...{ key: text, tree: "t", id: text, uri: text, path: text, sha256: text, view: "" },
        ...{ viewKind: "text" as const, text, fields: {}, vectors: { [embedder.id]: vectors[i]! } },
      })),
    );
    await store.cacheVectors(
      "e",
      texts.map((sha256, i) => ({ sha256, view: "", vec: vectors[i]! })),
    );
    store.tendSoon();
    while (await store.upkeep(() => true));
  };
  const vector = async () => {
    const table = (await store["table"](store["layout"].rowsName, "read"))!;
    const { name } = (await table.listIndices()).find((i) => i.columns[0]!.startsWith("vec_"))!;
    return (await table.indexStats(name))!;
  };
  await add(300);
  assert.equal((await vector()).numIndices, 1);
  for (let parts = 2; parts <= 4; parts++) {
    await add(257);
    const { numIndices, numUnindexedRows } = await vector();
    assert.deepEqual({ numIndices, numUnindexedRows }, { numIndices: parts, numUnindexedRows: 0 });
  }
  const asked = [{ sha256: "note 7", view: "" }];
  const [cached] = await store.cachedVectors("e", [...asked, { sha256: "none", view: "" }]);
  assert.deepEqual(cached!.vec, (await embedder.embedTexts(["note 7"]))[0]);
  // A merge between the two reads of a lookup leaves out nothing.
  const table = (await store["table"]("vectors", "read"))!;
  const take = table.takeRowIds.bind(table);
  const moved = t.mock.method(table, "takeRowIds", () => {
    moved.mock.restore();
    return take([2n ** 40n]);
  });
  assert.equal((await store.cachedVectors("e", asked)).length, 1);
  assert.equal(moved.mock.callCount(), 1);
  store.close();
});
