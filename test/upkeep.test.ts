import assert from "node:assert/strict";
import { it } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore } from "../src/lance-store.ts";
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
