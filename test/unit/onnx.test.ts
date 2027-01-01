import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { nodeFfi, onnxLoader } from "../../src/onnx.ts";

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
