import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { missingNative } from "../../src/native-install.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("native files in a nested Windows install, complete and missing each part", async (t) => {
  const dir = await tempDir("native");
  cleanupLast(t, dir);
  const root = createRequire(join(dir, "index.js"));
  const scan = () => missingNative(root, { platform: "win32", arch: "x64", musl: false }).parts;
  const lance = "@lancedb/lancedb";
  const binding = "@lancedb/lancedb-win32-x64-msvc";
  const onnx = "@huggingface/transformers/node_modules/onnxruntime-node";
  const bin = "bin/napi-v6/win32/x64";
  const sharp = "sharp/node_modules/@img/sharp-win32-x64";
  const binaries = [
    [`${lance}/node_modules/${binding}/index.node`, `LanceDB (${binding})`],
    [`${onnx}/${bin}/onnxruntime_binding.node`, `ONNX Runtime (onnxruntime-node/${bin})`],
    [`${onnx}/${bin}/onnxruntime.dll`, `ONNX Runtime (onnxruntime-node/${bin})`],
    [
      "sherpa-onnx-node/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node",
      "Speech runtime (sherpa-onnx-win-x64)",
    ],
    [`${sharp}/lib/sharp-win32-x64-1.2.3.node`, "Picture library (sharp win32-x64)"],
  ] as const;
  async function put(name: string, data = "") {
    const path = join(dir, "node_modules", name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  await Promise.all([
    put(`${lance}/index.js`),
    put("@huggingface/transformers/index.js"),
    put(`${onnx}/package.json`, '{"main":"dist/index.js"}'),
    put(`${onnx}/dist/index.js`),
    put("sherpa-onnx-node/index.js"),
    put("sharp/package.json", '{"version":"1.2.3","main":"dist/index.cjs"}'),
    put("sharp/dist/index.cjs"),
    put(`${sharp}/package.json`, '{"exports":{"./sharp.node":"./index.cjs"}}'),
    put(`${sharp}/index.cjs`),
    ...binaries.map(([name]) => put(name)),
  ]);
  assert.deepEqual(scan(), []);
  for (const [name, part] of binaries) {
    await unlink(join(dir, "node_modules", name));
    assert.deepEqual(scan(), [part]);
    await put(name);
  }
});

test("Intel Macs cannot repair an unsupported platform by reinstalling", () => {
  assert.throws(() => missingNative(undefined, { platform: "darwin", arch: "x64", musl: false }), {
    code: "platform_unsupported",
  });
});

test("Linux host detection excludes network lookups and restores the report setting", {
  skip: process.platform !== "linux",
}, (t) => {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const previous = report.excludeNetwork;
  const getReport = report.getReport.bind(report);
  const probe = t.mock.method(report, "getReport", () => {
    assert.equal(report.excludeNetwork, true);
    return getReport();
  });
  missingNative();
  missingNative();
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(report.excludeNetwork, previous);
});
