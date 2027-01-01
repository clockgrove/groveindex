import { withOnnx } from "../../src/onnx.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { currentDevice, modelSession, readProviders, withDevice } from "../../src/device.ts";

async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "device-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const [platform, arch, expected] of [
  ["linux", "x64", "cuda"],
  ["darwin", "arm64", "coreml"],
  ["win32", "x64", "dml"],
] as const) {
  for (const failure of ["load", "run"]) {
    it(`stub ${expected} ${failure} failure switches concurrent callers to CPU once`, async (t) => {
      const dir = await folder(t);
      const warn = t.mock.method(console, "warn", () => {});
      const loads: string[] = [];
      const session = withDevice("auto", () =>
        modelSession(
          dir,
          "clap",
          async (device) => {
            loads.push(device);
            if (device !== "cpu" && failure === "load") throw Error("load");
            return device;
          },
          { platform, arch },
        ),
      );
      if (failure === "run") {
        await session.ready();
        assert.equal((await readProviders(dir)).clap, expected);
      }
      const infer = () =>
        session.run((device) => {
          if (device !== "cpu") throw Error("run");
          return device;
        });
      assert.deepEqual(await Promise.all([infer(), infer()]), ["cpu", "cpu"]);
      assert.equal(await infer(), "cpu");
      assert.deepEqual(loads, [expected, "cpu"]);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0]?.arguments[0], new RegExp(expected));
      assert.equal((await readProviders(dir)).clap, "cpu");
      await assert.rejects(
        session.run(() => {
          throw Error("cpu failure");
        }),
        /cpu failure/,
      );
      assert.deepEqual(loads, [expected, "cpu"]);
    });
  }
}

it("unsupported hosts use CPU directly and concurrent overrides stay scoped", async (t) => {
  const dir = await folder(t);
  const values = await Promise.all(
    (["cpu", "auto"] as const).map((device) =>
      withDevice(device, async () => {
        await Promise.resolve();
        return currentDevice();
      }),
    ),
  );
  assert.deepEqual(values, ["cpu", "auto"]);
  const session = withDevice("auto", () =>
    modelSession(dir, "text", async (device) => device, { platform: "linux", arch: "arm64" }),
  );
  assert.equal((await readProviders(dir)).text, null);
  assert.equal(await session.run((device) => device), "cpu");
});

it("forced CPU runs an ONNX Identity graph through Transformers.js's native runtime", async (t) => {
  const dir = await folder(t);
  const ort = await withOnnx(async () =>
    createRequire(import.meta.resolve("@huggingface/transformers"))("onnxruntime-node"),
  );
  // ONNX IR 8, opset 13, Identity(x: float[1]) -> y: float[1].
  const identity = Buffer.from(
    "08083a370a100a017812017922084964656e746974791201675a0f0a0178120a0a08080112040a020801620f0a0179120a0a08080112040a0208014202100d",
    "hex",
  );
  const session = withDevice("cpu", () =>
    modelSession(
      dir,
      "text",
      async (device) => {
        assert.equal(device, "cpu");
        return ort.InferenceSession.create(identity, { executionProviders: [device] });
      },
      { platform: "linux", arch: "x64" },
    ),
  );
  const output = await session.run(async (model) => {
    try {
      return await model.run({ x: new ort.Tensor("float32", [12], [1]) });
    } finally {
      await model.release();
    }
  });
  assert.deepEqual(output.y.data, Float32Array.of(12));
  assert.equal((await readProviders(dir)).text, "cpu");
});

it("a failed CPU load is retried only on a later call, without logging model inputs", async (t) => {
  const dir = await folder(t);
  const warn = t.mock.method(console, "warn", () => {});
  const loads: string[] = [];
  const session = withDevice("auto", () =>
    modelSession(
      dir,
      "whisper",
      async (device) => {
        loads.push(device);
        if (loads.length <= 2) throw Error("private");
        return device;
      },
      { platform: "linux", arch: "x64" },
    ),
  );
  await assert.rejects(session.ready(), /private/);
  assert.deepEqual(loads, ["cuda", "cpu"]);
  assert.equal(await session.run((device) => device), "cpu");
  assert.deepEqual(loads, ["cuda", "cpu", "cpu"]);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [["whisper: cuda failed, falling back to CPU"]],
  );
});

it("eager reload preserves inference fallback until the new session runs", async (t) => {
  const dir = await folder(t);
  t.mock.method(console, "warn", () => {});
  const load = () =>
    withDevice("auto", () =>
      modelSession(dir, "text", async (device) => device, { platform: "linux", arch: "x64" }),
    );
  const first = load();
  await first.ready();
  assert.equal((await readProviders(dir)).text, "cuda");
  await first.run((device) => {
    if (device === "cuda") throw Error("inference");
  });
  const reopened = load();
  await reopened.ready();
  assert.equal((await readProviders(dir)).text, "cpu");
  await reopened.run((device) => assert.equal(device, "cuda"));
  assert.equal((await readProviders(dir)).text, "cuda");
});

it("failed fallback recording warns about stale status and preserves inference", async (t) => {
  const dir = await folder(t);
  const warn = t.mock.method(console, "warn", () => {});
  const session = withDevice("auto", () =>
    modelSession(dir, "text", async (device) => device, { platform: "linux", arch: "x64" }),
  );
  const value = await session.run(async (device) => {
    if (device === "cpu") return 42;
    const path = join(dir, ".provider-text");
    await rm(path);
    await mkdir(path);
    throw Error("inference");
  });
  assert.equal(value, 42);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [
      ["text: cuda failed, falling back to CPU"],
      ["text: could not record provider cpu, status may be stale"],
    ],
  );
});

it("a machine without CUDA's libraries loads on the CPU, with no failed try", async (t) => {
  const dir = await folder(t);
  const warn = t.mock.method(console, "warn", () => {});
  const loads: string[] = [];
  const session = withDevice("auto", () =>
    modelSession(
      dir,
      "text",
      async (device) => {
        loads.push(device);
        return device;
      },
      { platform: "linux", arch: "x64", cudaLacks: () => "libcublasLt.so.13" },
    ),
  );
  assert.equal(await session.run((device) => device), "cpu");
  assert.deepEqual(loads, ["cpu"]);
  assert.equal(warn.mock.callCount(), 0);
});
