import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

it("bounds the format and readiness probes", async () => {
  const store = new MemoryStore();
  const index = await LocalIndex.open({
    dir: ".",
    store,
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  const expired = { code: "deadline_exceeded" };
  await assert.rejects(index.format({ deadlineMs: 0 }), expired);
  await assert.rejects(index.ready({ deadlineMs: 0 }), expired);
  const signal = AbortSignal.abort();
  await assert.rejects(index.format({ signal }), expired);
  await assert.rejects(index.ready({ signal }), expired);
});

it("stops status before conversion when aborted during format lookup", async () => {
  const store = new MemoryStore();
  let conversions = 0;
  const index = await LocalIndex.open({
    dir: ".",
    store,
    fields: {},
    embedder: new ScriptedEmbedder(),
    source: {
      list: async () => [],
      load: async () => assert.fail("unexpected load"),
      conversionStatus: async () => {
        conversions++;
        assert.fail("unexpected conversion");
      },
    },
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<undefined>();
  store.format = () => {
    started.resolve();
    return release.promise;
  };
  const controller = new AbortController();
  const status = index.status({ signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(status, { code: "deadline_exceeded" });
  release.resolve(undefined);
  await setImmediate();
  assert.equal(conversions, 0);
});
