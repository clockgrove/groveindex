import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { findAcross } from "../../src/find-across.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";

const expired = { name: "GroveIndexError", code: "deadline_exceeded" };

it("rejects the entire search and stops after an in-flight store call returns", async () => {
  const gate = Promise.withResolvers<void>();
  const store = new MemoryStore();
  let scanned = false;
  const scan = store.scan.bind(store);
  store.scan = async function* (filter) {
    scanned = true;
    yield* scan(filter);
  };
  let queried = false;
  store.embedders = async () => {
    await gate.promise;
    return [];
  };
  store.query = async () => {
    queried = true;
    return [];
  };
  const options = { dir: ".", fields: {}, embedder: new ScriptedEmbedder() };
  const slow = await LocalIndex.open({ ...options, store });
  const fast = await LocalIndex.open({ ...options, store: new MemoryStore() });
  await assert.rejects(findAcross([fast, slow], { deadlineMs: 40 }), expired);
  gate.resolve();
  await setImmediate();
  assert.equal(queried, false);
  assert.equal(scanned, false);
  await slow.find({});
  assert.equal(scanned, true);
  await slow.find({ words: "lantern", mode: "keyword" });
  assert.equal(queried, true);
});

it("rejects expired and invalid budgets before reading", async () => {
  const index = await LocalIndex.open({
    dir: ".",
    store: new MemoryStore(),
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  await assert.rejects(index.describe({ deadlineMs: 0 }), expired);
  await assert.rejects(index.collections({ signal: AbortSignal.abort() }), expired);
  await assert.rejects(index.status({ deadlineMs: -1 }), { code: "invalid_input" });
});

it("aborts the hosted query in progress", async () => {
  const controller = new AbortController();
  let aborted = false;
  const embedder = hostedEmbedder({
    route: "jina",
    vendor: "jina",
    model: "jina-embeddings-v4",
    dimension: 1024,
    retention: "provider-terms",
    key: { keyEnv: "HOSTED_KEY" },
    env: { HOSTED_KEY: "test" },
    fetch: async (_input, init) => {
      controller.abort();
      aborted = init?.signal?.aborted === true;
      throw new Error("cancelled");
    },
  });
  const index = await LocalIndex.open({ dir: ".", store: new MemoryStore(), fields: {}, embedder });
  await assert.rejects(
    index.find({ words: "trees", embedQuery: true, signal: controller.signal }),
    expired,
  );
  assert.equal(aborted, true);
});
