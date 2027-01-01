import assert from "node:assert/strict";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { Worker } from "node:worker_threads";
import { nodeFfi, withOnnx } from "../../src/onnx.ts";

function loadedRuntime() {
  const { DynamicLibrary } = nodeFfi();
  const kernel = new DynamicLibrary("kernel32.dll");
  try {
    const handle = kernel.getFunction("GetModuleHandleW", {
      arguments: ["buffer"],
      return: "pointer",
    });
    const filename = kernel.getFunction("GetModuleFileNameW", {
      arguments: ["pointer", "buffer", "uint32"],
      return: "uint32",
    });
    const module = handle(Buffer.from("onnxruntime.dll\0", "utf16le"));
    assert.notEqual(module, 0n);
    const file = Buffer.alloc(65536);
    const length = filename(module, file, file.length / 2);
    assert.ok(length > 0 && length < file.length / 2);
    return file.toString("utf16le", 0, length * 2);
  } finally {
    kernel.close();
  }
}

it("checks the packaged DLL before real inference (Windows runner cannot force an older System32 DLL)", async () => {
  const require = createRequire(import.meta.resolve("@huggingface/transformers"));
  if (process.platform === "win32" && process.arch === "x64") {
    // The worker that first reserved the DLL can finish before another worker needs it.
    const worker = new Worker(
      `
      import(${JSON.stringify(import.meta.resolve("../../src/onnx.ts"))})
        .then(({withOnnx}) => withOnnx(async () => {}));
    `,
      { eval: true },
    );
    assert.deepEqual(await once(worker, "exit"), [0]);
    const root = dirname(dirname(require.resolve("onnxruntime-node")));
    const expected = join(root, "bin/napi-v6/win32/x64/onnxruntime.dll");
    assert.equal(realpathSync.native(loadedRuntime()), realpathSync.native(expected));
    assert.ok(createRequire(import.meta.url)("sherpa-onnx-node").onnxruntimeVersion);
  }
  const ort = await withOnnx(async () => require("onnxruntime-node"));
  // ONNX IR 8, opset 13, Identity(x: float[1]) -> y: float[1].
  const identity = Buffer.from(
    "08083a370a100a017812017922084964656e746974791201675a0f0a0178120a0a08080112040a020801620f0a0179120a0a08080112040a0208014202100d",
    "hex",
  );
  const session = await ort.InferenceSession.create(identity, { executionProviders: ["cpu"] });
  try {
    const output = await session.run({ x: new ort.Tensor("float32", [12], [1]) });
    assert.deepEqual(output.y.data, Float32Array.of(12));
  } finally {
    await session.release();
  }
});
