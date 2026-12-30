import assert from "node:assert/strict";
import { test } from "node:test";
import { Tensor } from "@huggingface/transformers";
import { loadTextModel, loadReranker, poolText } from "../../src/text-model.ts";

test("BGE takes CLS and mean pooling ignores padding, normalizing each passage independently", async () => {
  const hidden = new Tensor("float32", new Float32Array([3, 0, 0, 4, 0, 2, 100, 100]), [2, 2, 2]);
  const mask = new Tensor("int64", new BigInt64Array([1n, 1n, 1n, 0n]), [2, 2]);
  assert.deepEqual(await poolText(hidden, mask, true), [
    new Float32Array([1, 0]),
    new Float32Array([0, 1]),
  ]);
  assert.deepEqual(await poolText(hidden, mask, false), [
    new Float32Array([0.6, 0.8]),
    new Float32Array([0, 1]),
  ]);
});

test("local passage and reranking models require installed files", async () => {
  const manifest = {
    id: "absent",
    revision: "test",
    dimension: 384,
    repo: "",
    primaryBase: "",
    mirrorBase: "",
    files: [{ path: "config.json", bytes: 1, sha256: "" }],
  };
  for (const load of [loadTextModel, loadReranker]) {
    await assert.rejects(load("test", manifest), { code: "model_missing" });
  }
});
