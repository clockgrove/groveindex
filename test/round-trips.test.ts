import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { LocalIndex, LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const note = (id: string) => ({ id, markdown: `# ${id}\n\nA note about the lantern ${id}.` });

async function onBucket(t: TestContext) {
  const dir = await tempDir("round-trips");
  t.after(() => cleanup(dir));
  const { bucket, endpoint, region, credentials, requests } = await startConditionalS3(t);
  const open = async () => {
    const index = (await openIndex({
      backend: "local",
      dir,
      fields: {},
      embedder: new ScriptedEmbedder(),
      store: withServerHttp({
        uri: `s3://${bucket}/index`,
        options: { endpoint, region },
        env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
        credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
      }) as LocalIndexOptions["store"],
    })) as LocalIndex;
    t.after(() => index.close());
    return index;
  };
  const count = async (work: () => Promise<unknown>) => {
    const before = requests.length;
    await work();
    return requests.length - before;
  };
  return { open, count };
}

test("a search and a put on a bucket make few requests", { timeout: 300_000 }, async (t) => {
  const { open, count } = await onBucket(t);
  const index = await open();
  await index.put(Array.from({ length: 60 }, (_, i) => note(`note-${i}`)));
  await index.put(note("one"));
  for (const mode of ["keyword", "hybrid"] as const) {
    const search = { words: "lantern note", mode, limit: 20 };
    assert.equal((await index.find(search)).hits.length, 20);
    // It made 104 by words when each of the 20 hits was read on its own.
    const made = await count(() => index.find(search));
    assert.ok(made <= 35, `${mode}: ${made}`);
  }
  // It made 300 when each read looked at the bucket again.
  const made = await count(() => index.put(note("two")));
  assert.ok(made <= 130, `put: ${made}`);
});

test("a search on a bucket sees what another writer just committed", {
  timeout: 300_000,
}, async (t) => {
  const { open } = await onBucket(t);
  const [first, second] = [await open(), await open()];
  const found = async (index: LocalIndex) =>
    (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();
  await first.put(note("a"));
  assert.deepEqual(await found(first), ["a"]);
  assert.deepEqual(await found(second), ["a"]);
  await first.leasedStore?.releaseLease();
  await second.put(note("b"));
  assert.deepEqual(await found(second), ["a", "b"]);
  assert.deepEqual(await found(first), ["a", "b"]);
  await second.leasedStore?.releaseLease();
  await first.remove(["a"]);
  assert.deepEqual(await found(first), ["b"]);
  assert.deepEqual(await found(second), ["b"]);
});

test("a writer whose lease ran out sees what the next one committed", {
  timeout: 300_000,
}, async (t) => {
  const { open } = await onBucket(t);
  const [first, second] = [await open(), await open()];
  const found = async (index: LocalIndex) =>
    (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();
  await first.put(note("a"));
  assert.deepEqual(await found(first), ["a"]);
  await assert.rejects(second.put(note("b")), { code: "store_locked" });
  // A lease lasts a minute, and the first writer never gives its own back.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  await second.put(note("b"));
  assert.deepEqual(await found(first), ["a", "b"]);
});
