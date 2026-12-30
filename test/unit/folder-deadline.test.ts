import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { lazyEmbedder } from "../../src/lazy-model.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { MODEL_MANIFEST } from "../../src/model-manifest.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { folderStatus, pendingFolder } from "../../src/surface.ts";

const expired = { name: "GroveIndexError", code: "deadline_exceeded" };

it("bounds pendingFolder while it is still looking up converters", async () => {
  const index = await LocalIndex.open({
    dir: ".",
    fields: {},
    store: new MemoryStore(),
    embedder: new ScriptedEmbedder(),
  });
  const gate = Promise.withResolvers<void>();
  const description = await index.describe();
  let signal: AbortSignal | undefined;
  index.describe = async (options) => {
    signal = options?.signal;
    await gate.promise;
    return description;
  };
  try {
    await assert.rejects(pendingFolder(index, ".", { deadlineMs: 40 }), expired);
    assert.equal(signal?.aborted, true);
  } finally {
    gate.resolve();
  }
});

it("stops folderStatus before looking up converters when status is cancelled", async () => {
  const index = await LocalIndex.open({
    dir: ".",
    fields: {},
    store: new MemoryStore(),
    embedder: new ScriptedEmbedder(),
  });
  const controller = new AbortController();
  const status = await index.status();
  let described = false;
  index.status = async () => {
    controller.abort();
    return status;
  };
  index.describe = async () => {
    described = true;
    throw new Error("unexpected description");
  };
  await assert.rejects(folderStatus(index, ".", { signal: controller.signal }), expired);
  await setImmediate();
  assert.equal(described, false);
});

it("does not start inference for a cancelled search when its model finishes loading", async () => {
  const controller = new AbortController();
  const model = new ScriptedEmbedder();
  let inferred = false;
  model.embedTexts = async () => {
    inferred = true;
    return [];
  };
  const embedder = lazyEmbedder(MODEL_MANIFEST, "image", async () => {
    controller.abort();
    return model;
  });
  const index = await LocalIndex.open({ dir: ".", fields: {}, store: new MemoryStore(), embedder });
  await assert.rejects(index.find({ words: "trees", signal: controller.signal }), expired);
  await setImmediate();
  assert.equal(inferred, false);
  assert.equal(embedder.ready?.(), true);
});
