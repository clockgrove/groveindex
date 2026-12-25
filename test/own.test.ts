import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BlobSource,
  type Index,
  type OpenIndexOptions,
  type Reranker,
  ScriptedEmbedder,
  findAcross,
  openBlobSource,
  openIndex,
  pendingSource,
  startServer,
  syncSource,
  waitForJob,
} from "../src/index.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("an index, a reranker and a blob source come from GroveIndex only", async (t) => {
  const dir = await tempDir("own");
  t.after(() => cleanup(dir));
  const options = { backend: "local", dir, embedder: new ScriptedEmbedder(), fields: {} } as const;
  const index = await openIndex(options);
  t.after(() => index.close());

  const { find, describe } = index;
  // @ts-expect-error an index is not written by hand
  const byHand: Index = { find, describe };
  const copied: Index = { ...index, find: index.find.bind(index) };
  const source = { list: async () => [], load: async () => assert.fail("nothing to load") };
  for (const made of [byHand, copied])
    for (const take of [
      () => startServer({ indexes: [made], keys, listen: false }),
      () => findAcross([index, made], { words: "lantern" }),
      () => syncSource(made, source),
      () => pendingSource(made, source),
      () => waitForJob(made, "job"),
    ])
      await assert.rejects(take, { code: "invalid_input", hint: /openIndex/ });

  // @ts-expect-error a reranker is not written by hand
  const reranker: Reranker = async (_: string, texts: string[]) => texts.map(() => 1);
  await assert.rejects(openIndex({ ...options, reranker }), {
    code: "invalid_input",
    hint: /loadReranker/,
  });

  // @ts-expect-error a blob source is not written by hand
  const blobs: BlobSource = { uri: dir, read: async () => ({ found: false, reason: "missing" }) };
  await assert.rejects(index.jobs({ blobs }), { code: "invalid_input", hint: /openBlobSource/ });
  await index.jobs({ blobs: await openBlobSource({ uri: dir }) });

  // @ts-expect-error nor does an index take an open store
  const store: OpenIndexOptions = { ...options, store: new MemoryStore() };
  assert.ok(store);
});
