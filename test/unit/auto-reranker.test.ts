import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { McpReranker, lastMcpReranker, mcpChoice } from "../../src/auto-reranker.ts";
import { main } from "../../src/cli.ts";
import { cudaHost } from "../../src/cuda.ts";
import { modelSession, withDevice } from "../../src/device.ts";
import { LocalIndex } from "../../src/local.ts";
import { GTE_RERANKER_MANIFEST, providerManifest } from "../../src/model-manifest.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const manifest = providerManifest(GTE_RERANKER_MANIFEST, "cuda");

async function fixture(t: TestContext) {
  const folder = await tempDir("mcp-rerank");
  const models = join(folder, "models");
  const { platform, arch } = cudaHost;
  Object.assign(cudaHost, { platform: "linux", arch: "x64" });
  const auto = new McpReranker();
  t.after(async () => {
    Object.assign(cudaHost, { platform, arch });
    await auto.close();
    await cleanup(folder);
  });
  for (const f of manifest.files) {
    const path = join(models, manifest.id, f.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
  return { o: { folder, models }, auto };
}

test("MCP selects installed FP16 only for default local models without an explicit choice", async (t) => {
  const { o } = await fixture(t);
  await withDevice("auto", async () => {
    assert.equal(await mcpChoice(o), undefined);
    assert.deepEqual(await mcpChoice({ ...o, reranker: "none" }), {
      name: "none",
      reason: "--reranker none",
    });
    assert.deepEqual(await mcpChoice({ ...o, reranker: "bundled" }), { name: "bundled" });
    for (const extra of [
      { server: "http://localhost" },
      { embedder: new ScriptedEmbedder() },
      { spaces: [new ScriptedEmbedder()] },
    ])
      assert.equal((await mcpChoice({ ...o, ...extra }))?.name, "none");
    await writeFile(join(o.models, ".no-rerank"), "");
    assert.equal((await mcpChoice(o))?.reason, "setup --no-rerank");
  });
});

test("CUDA failure never retries automatic inference on CPU and reports the failed load", async (t) => {
  const { o, auto } = await fixture(t);
  const devices: string[] = [];
  const session = withDevice("auto", () =>
    modelSession(
      o.models,
      "reranker",
      async (device) => {
        devices.push(device);
        return device;
      },
      { platform: "linux", arch: "x64" },
      false,
      true,
    ),
  );
  await assert.rejects(
    session.run(async () => {
      throw Error("out of memory");
    }),
    /out of memory/,
  );
  assert.deepEqual(devices, ["cuda"]);
  // A real child cannot warm up with empty model files, even on a CUDA runner.
  await withDevice("auto", () => auto.start(o));
  await auto.close();
  assert.equal(auto.status.name, "none");
  assert.match(auto.status.reason!, /CUDA load or inference failed/);
  assert.deepEqual(await lastMcpReranker(o), auto.status);
  let output = "";
  const code = await main(
    [
      "status",
      "--folder",
      o.folder,
      "--state",
      o.folder,
      "--models",
      o.models,
      "--embedder",
      "scripted",
      "--json",
    ],
    {
      stdout: (line) => {
        output += line;
      },
      stderr: () => {},
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output).reranker, auto.status);
});

test("pending load leaves real searches in fusion order until ready and after a scoring failure", async (t) => {
  const { o, auto } = await fixture(t);
  const index = await LocalIndex.open({
    dir: join(o.folder, "index"),
    fields: {},
    embedder: new ScriptedEmbedder(),
    mcpReranker: auto,
  });
  try {
    await index.put([
      { id: "a", markdown: "garden bed" },
      { id: "b", markdown: "garden soil" },
    ]);
    const find = async () => (await index.find({ words: "garden" })).hits.map((hit) => hit.id);
    const baseline = await find();
    assert.equal(baseline.length, 2);
    const ready = Promise.withResolvers<Reranker>();
    const launched = Promise.withResolvers<() => void>();
    const loading = withDevice("auto", () =>
      auto.start(o, (_, fail) => {
        launched.resolve(fail);
        return { ready: ready.promise, close() {} };
      }),
    );
    const fail = await launched.promise;
    assert.deepEqual((await index.status()).reranker, { name: "none", reason: "loading" });
    assert.deepEqual(await find(), baseline);
    let calls = 0;
    ready.resolve(
      rerankerOf(async () => {
        if (++calls === 1) return [0, 1];
        fail();
        throw Error("out of memory");
      }),
    );
    await loading;
    assert.deepEqual((await index.status()).reranker, { name: manifest.id });
    assert.deepEqual(await find(), baseline.toReversed());
    assert.deepEqual(await find(), baseline);
    assert.deepEqual(await find(), baseline);
    assert.equal(calls, 2);
    assert.equal((await index.status()).reranker?.name, "none");
  } finally {
    await index.close();
  }
});
