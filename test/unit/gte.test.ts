import assert from "node:assert/strict";
import { test } from "node:test";
import { modelSession, withDevice } from "../../src/device.ts";
import { GTE_RERANKER_MANIFEST, providerManifest, isPinned } from "../../src/model-manifest.ts";
import { loadReranker } from "../../src/text-model.ts";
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
