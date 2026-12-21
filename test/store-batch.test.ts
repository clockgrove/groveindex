import assert from "node:assert/strict";
import { it } from "node:test";
import type { Embedder } from "../src/embedder.ts";
import { startOver } from "../src/find.ts";
import { refreshTree } from "../src/indexer.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Store } from "../src/store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

function observedStore() {
  const batches: string[][] = [];
  let active: string[] | undefined;
  const memory: Store = new MemoryStore();
  memory.batch = async (work) => {
    assert.equal(active, undefined);
    active = [];
    try {
      await work();
      batches.push(active);
    } finally {
      active = undefined;
    }
  };
  const store = new Proxy(memory, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        active?.push(String(key));
        return value.apply(target, args);
      };
    },
  });
  return { store, batches };
}

it("put and remove commit each page of rows with its sources", async (t) => {
  const { store, batches } = observedStore();
  const dir = await tempDir("batch");
  const embedder = new ScriptedEmbedder(8);
  const index = await LocalIndex.open({ dir, embedder, store, fields: {} });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const ids = Array.from({ length: 257 }, (_, i) => String(i));
  await index.put(ids.map((id) => ({ id, markdown: "word" })));
  assert.deepEqual(
    batches.map((b) => b.slice(-3)),
    Array(5).fill(["removePaths", "upsert", "putSources"]),
  );
  batches.length = 0;
  await index.remove(ids);
  assert.deepEqual(batches, Array(2).fill(["removePaths", "removeSources"]));
  assert.deepEqual(await store.sources("default"), []);
  assert.deepEqual(await store.query({ limit: 1 }), []);
});

it("a tree reset restores other origins and records embedders in the same batch", async () => {
  const { store, batches } = observedStore();
  store.resetOrigin = undefined;
  const embedder = new ScriptedEmbedder(8);
  await refreshTree({
    store,
    tree: "t",
    fields: {},
    embedders: [embedder],
    source: {
      origin: "kept",
      list: async () => [{ id: "a", path: "a", uri: "doc:a", version: "1", text: "word" }],
      load: async () => ({ bytes: new Uint8Array([1]), views: [] }),
    },
  });
  batches.length = 0;
  await startOver(store, [embedder], "t", "removed");
  assert.deepEqual(
    batches.map((b) => b.slice(-4)),
    [["resetTree", "upsert", "putSources", "recordEmbedders"]],
  );
  assert.equal((await store.sources("t"))[0]?.origin, "kept");
  assert.equal((await store.query({ limit: 1 }))[0]?.row.id, "a");
});

it("job completion commits the vectors with the corresponding job update", async () => {
  const { store, batches } = observedStore();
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
      submit: async (_, bytes) => String(bytes[0]),
      poll: async (job) => ({
        status: "ready",
        segments: [{ vector: Float32Array.of(0, 1), ...(job === "2" && { startS: 0, endS: 2 }) }],
      }),
    },
  };
  await refreshTree({
    store,
    tree: "t",
    fields: {},
    embedders: [embedder],
    source: {
      list: async () => ["1", "2"].map((id) => ({ id, path: id, uri: "doc:" + id, version: "1" })),
      load: async ({ id }) => ({
        bytes: Uint8Array.of(Number(id)),
        views: [{ kind: "video", view: "clip", video: Uint8Array.of(Number(id)) }],
      }),
    },
  });
  assert.deepEqual(batches.slice(0, 2), [
    ["cacheVectors", "removeJobs"],
    ["cacheVectors", "recordJobs"],
  ]);
});
