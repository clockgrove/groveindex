import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { once } from "node:events";
import fs from "node:fs/promises";
import { locks, Worker } from "node:worker_threads";
import { loadSpeech, speechModel } from "../../src/speech.ts";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { nodeFfi, onnxLoader, withOnnx } from "../../src/onnx.ts";

const windows = { platform: "win32", arch: "x64" } as const;
const runtime = createRequire(import.meta.resolve("@huggingface/transformers")).resolve(
  "onnxruntime-node",
);
const dll = join(dirname(dirname(runtime)), "bin/napi-v6/win32/x64/onnxruntime.dll");

it("loads the package DLL once before concurrent and later Windows x64 sessions", async () => {
  assert.ok(existsSync(dll));
  const events: string[] = [];
  const start = onnxLoader(windows, async (path) => {
    await Promise.resolve();
    events.push(path);
  });
  const open = async () => events.push("runtime");
  await Promise.all([start(open), start(open)]);
  await start(open);
  assert.deepEqual(events, [dll, "runtime", "runtime", "runtime"]);
  for (const host of [
    { platform: "linux", arch: "x64" },
    { platform: "win32", arch: "arm64" },
    { platform: "darwin", arch: "arm64" },
  ] as const) {
    const other = onnxLoader(host, async () => assert.fail("unexpected preload"));
    assert.equal(await other(async () => "ready"), "ready");
  }
});

it("continues after a failed preload or missing FFI and explains both DLLs on failure", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const emit = process.emitWarning;
  t.mock.method(process, "getBuiltinModule", () => undefined);
  for (const load of [
    async () => {
      throw new Error("access denied");
    },
    async () => {
      nodeFfi();
    },
  ]) {
    const start = onnxLoader(windows, load);
    assert.equal(await start(async () => 42), 42);
    assert.equal(process.emitWarning, emit);
    const signal = AbortSignal.abort();
    await assert.rejects(
      start(async () => signal.throwIfAborted()),
      (e) => e === signal.reason,
    );
    const missing = new GroveIndexError("model_missing", "Missing files", {
      hint: "gidx setup",
      details: { missing: ["model.onnx"] },
    });
    await assert.rejects(
      start(async () => {
        throw missing;
      }),
      (error) =>
        error instanceof GroveIndexError &&
        error.code === missing.code &&
        error.hint === missing.hint &&
        error.details === missing.details &&
        error.message.includes(dll),
    );
    const frozen = Object.freeze(new Error("binding failed"));
    await assert.rejects(
      start(async () => {
        throw frozen;
      }),
      (error: Error) => error.cause === frozen && error.message.includes(dll),
    );
    await assert.rejects(
      start(async () => {
        throw new Error("session failed");
      }),
      (error: Error) => {
        assert.match(error.message, /^session failed /);
        assert.ok(error.message.includes(dll));
        assert.match(error.message, /System32[/\\]onnxruntime\.dll/);
        assert.match(error.message, /Update Node\.js.*reinstall GroveIndex/);
        return true;
      },
    );
  }
  assert.equal(warnings.mock.callCount(), 2);
});

it("only the FFI experimental warning is absent from Node output", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { nodeFfi } from ${JSON.stringify(import.meta.resolve("../../src/onnx.ts"))};
    const emit = process.emitWarning;
    const builtin = process.getBuiltinModule;
    process.getBuiltinModule = (name) => {
      process.emitWarning("during lookup", "ExperimentalWarning");
      return builtin(name);
    };
    nodeFfi();
    if (emit !== process.emitWarning) throw new Error("warning hook left installed");
    process.emitWarning("another feature", "ExperimentalWarning");
    process.emitWarning("ordinary warning");
  `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /FFI is an experimental feature/);
  assert.match(result.stderr, /ExperimentalWarning: during lookup/);
  assert.match(result.stderr, /ExperimentalWarning: another feature/);
  assert.match(result.stderr, /Warning: ordinary warning/);
});

it("keeps an idle worker alive while another thread holds the runtime lock", async () => {
  const messages: string[] = [];
  const { exited } = await locks.request("groveindex:onnxruntime.dll", async () => {
    const worker = new Worker(
      `
    const { parentPort, locks } = require("node:worker_threads");
    import(${JSON.stringify(import.meta.resolve("../../src/onnx.ts"))}).then(({onnxLoader}) => {
      const start = onnxLoader({ platform: "win32", arch: "x64" }, async () => {
        parentPort.postMessage("loaded");
      });
      start(async () => parentPort.postMessage("opened"));
      setImmediate(async () => {
        const { pending } = await locks.query();
        parentPort.postMessage(pending.some(lock => lock.name === "groveindex:onnxruntime.dll") ? "waiting" : "not queued");
      });
    });
  `,
      { eval: true },
    );
    const exited = once(worker, "exit");
    worker.on("message", (message) => messages.push(message));
    assert.deepEqual(await Promise.race([once(worker, "message"), exited]), ["waiting"]);
    return { exited };
  });
  assert.deepEqual(await exited, [0]);
  assert.deepEqual(messages, ["waiting", "loaded", "opened"]);
});

it("opens a session when the worker holding the runtime lock is terminated", async (t) => {
  const owner = new Worker(
    `
    const { parentPort, locks } = require("node:worker_threads");
    locks.request("groveindex:onnxruntime.dll", () => {
      parentPort.postMessage("holding");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
    `,
    { eval: true },
  );
  t.after(async () => {
    await owner.terminate();
  });
  assert.deepEqual(await once(owner, "message"), ["holding"]);
  const events: string[] = [];
  const start = onnxLoader(windows, (path) => {
    events.push(path);
  });
  const opened = start(async () => events.push("opened"));
  const { pending } = await locks.query();
  assert.ok(pending.some((lock) => lock.name === "groveindex:onnxruntime.dll"));
  assert.deepEqual(events, []);
  await owner.terminate();
  await opened;
  assert.deepEqual(events, [dll, "opened"]);
});

it("prepares before Whisper language detection and preserves cancellation and decode errors", async (t) => {
  const id = "whisper-large-v3-turbo";
  // Supply only the file sizes GroveConvert checks before returning its lazy transcriber.
  const sizes = new Map(
    speechModel(id).files.map((f) => [join("models", f.folder, f.path), f.bytes]),
  );
  const stat = t.mock.method(fs, "stat", async (path: string) => ({ size: sizes.get(path) }));
  syncBuiltinESMExports();
  t.after(() => {
    stat.mock.restore();
    syncBuiltinESMExports();
  });
  const warning = t.mock.method(console, "warn", () => {});
  const failed = onnxLoader(windows, async () => {
    throw new Error("no FFI");
  });
  t.mock.method(withOnnx, "prepare", failed.prepare);
  const whisper = await loadSpeech(id, "models");
  assert.ok(whisper.detectLanguage);
  const audio = { samples: new Float32Array(160), sampleRate: 16000 };
  assert.equal(await whisper.detectLanguage(audio), undefined);
  assert.equal(warning.mock.callCount(), 1);
  const signal = AbortSignal.abort();
  await assert.rejects(whisper.transcribe(audio, { signal }), (e) => e === signal.reason);
  const broken = new Error("broken recording");
  async function* recording() {
    yield audio;
    throw broken;
  }
  await assert.rejects(whisper.transcribe(recording()), (e) => e === broken);
  assert.equal(broken.message, "broken recording");
});

it("releases the lock for a worker after a synchronous preload failure", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const start = onnxLoader(windows, () => {
    throw new Error("access denied");
  });
  assert.equal(await start(async () => "fallback"), "fallback");
  assert.equal(warnings.mock.callCount(), 1);
  const { held } = await locks.query();
  assert.ok(!held.some((lock) => lock.name === "groveindex:onnxruntime.dll"));

  const worker = new Worker(
    `
    const { parentPort } = require("node:worker_threads");
    import(${JSON.stringify(import.meta.resolve("../../src/onnx.ts"))}).then(({onnxLoader}) => {
      const start = onnxLoader({ platform: "win32", arch: "x64" }, path => parentPort.postMessage(path));
      return start(async () => parentPort.postMessage("opened"));
    });
    `,
    { eval: true },
  );
  const messages: string[] = [];
  worker.on("message", (message) => messages.push(message));
  assert.deepEqual(await once(worker, "exit"), [0]);
  assert.deepEqual(messages, [dll, "opened"]);
});
