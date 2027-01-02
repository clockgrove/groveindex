import assert from "node:assert/strict";
import { test } from "node:test";
import { modelSession, withDevice } from "../../src/device.ts";
import {
  GTE_RERANKER_MANIFEST,
  RERANKER_MANIFEST,
  providerManifest,
  isPinned,
  localRerankerManifest,
} from "../../src/model-manifest.ts";
import { assertModelFiles } from "../../src/siglip2.ts";
import { LOCAL_RERANK_SETTINGS, loadReranker } from "../../src/text-model.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("only CUDA selects fp16 and a failed CUDA session selects full precision on CPU", async (t) => {
  const dir = await tempDir("gte");
  t.after(() => cleanup(dir));
  assert.ok(isPinned(GTE_RERANKER_MANIFEST));
  const graphs = (provider: string) =>
    providerManifest(GTE_RERANKER_MANIFEST, provider)
      .files.filter((f) => f.path.endsWith(".onnx"))
      .map((f) => f.path);
  for (const provider of ["cpu", "dml", "coreml", "webgpu"])
    assert.deepEqual(graphs(provider), ["onnx/model.onnx"]);
  const loads: string[] = [];
  const session = withDevice("auto", () =>
    modelSession(
      dir,
      "reranker",
      async (provider) => {
        loads.push(...graphs(provider));
        return provider;
      },
      { platform: "linux", arch: "x64" },
    ),
  );
  await session.run((provider) => {
    if (provider === "cuda") throw new Error("simulated card failure");
  });
  assert.equal(session.provider, "cpu");
  assert.deepEqual(loads, ["onnx/model_fp16.onnx", "onnx/model.onnx"]);
});

test("GTE rejects invalid passage lengths before loading", async () => {
  for (const maxTextTokens of [0, 1.5, 513, NaN])
    await assert.rejects(loadReranker(".", GTE_RERANKER_MANIFEST, { maxTextTokens }), {
      code: "invalid_input",
    });
});

test("missing reranker files keep the selected card without a CPU retry", async (t) => {
  const dir = await tempDir("gte");
  t.after(() => cleanup(dir));
  for (const manifest of [GTE_RERANKER_MANIFEST, RERANKER_MANIFEST]) {
    const loads: string[] = [];
    const session = withDevice("auto", () =>
      modelSession(
        dir,
        "reranker",
        async (provider) => {
          loads.push(provider);
          return assertModelFiles(dir, providerManifest(manifest, provider), "reranker");
        },
        { platform: "linux", arch: "x64" },
      ),
    );
    await assert.rejects(session.ready(), { code: "model_missing" });
    assert.equal(session.provider, "cuda");
    await assert.rejects(session.ready(), { code: "model_missing" });
    assert.deepEqual(loads, ["cuda", "cuda"]);
  }
});

test("disposal drains active calls and a concurrent new call waits for release", async (t) => {
  const dir = await tempDir("gte");
  t.after(() => cleanup(dir));
  const events: string[] = [];
  const session = withDevice("cpu", () =>
    modelSession(dir, "reranker", async () => {
      events.push("load");
      return {};
    }),
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const scoring = session.run(async () => {
    started.resolve();
    await finish.promise;
    events.push("scored");
  });
  await started.promise;
  const disposal = session.dispose(async () => {
    events.push("release");
  });
  const next = session.run(() => {
    events.push("next");
  });
  finish.resolve();
  await Promise.all([scoring, disposal, next]);
  assert.deepEqual(events, ["load", "scored", "release", "load", "next"]);
});

test("document reranker selection uses the product ModernBERT graph and settings", () => {
  assert.equal(localRerankerManifest("gte-reranker-modernbert-base"), GTE_RERANKER_MANIFEST);
  assert.equal(localRerankerManifest("bundled"), RERANKER_MANIFEST);
  assert.equal(localRerankerManifest("gateway/vendor/model"), undefined);
  assert.deepEqual(LOCAL_RERANK_SETTINGS, {
    documents: 10,
    passages: 3,
    headings: true,
    blend: true,
  });
});
