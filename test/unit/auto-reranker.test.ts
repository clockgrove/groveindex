import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { McpReranker, lastMcpReranker, mcpChoice } from "../../src/auto-reranker.ts";
import { main } from "../../src/cli.ts";
import { cudaHost } from "../../src/cuda.ts";
import { modelSession, withDevice } from "../../src/device.ts";
import { LocalIndex } from "../../src/local.ts";
import { GTE_RERANKER_MANIFEST, providerManifest } from "../../src/model-manifest.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { LOCAL_RERANK_SETTINGS } from "../../src/text-model.ts";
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
    const path = join(o.models, ".mcp-reranker");
    await writeFile(path, JSON.stringify({ name: manifest.id }));
    assert.equal((await withDevice("cpu", () => lastMcpReranker(o))).reason, "CUDA not selected");
    const file = join(o.models, manifest.id, manifest.files[0]!.path);
    await rm(file);
    const missing = await lastMcpReranker(o);
    assert.equal(missing.reason, manifest.id + " FP16 not installed");
    await writeFile(path, JSON.stringify(missing));
    await writeFile(file, "");
    assert.equal((await lastMcpReranker(o)).reason, "MCP has not tried CUDA yet");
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
  await withDevice("auto", () =>
    auto.start(o, { warm: async () => ({}), warmMedia: async () => {} }),
  );
  await auto.close();
  assert.equal(auto.status.name, "none");
  assert.match(auto.status.reason!, /CUDA load or inference failed/);
  assert.deepEqual(await withDevice("auto", () => lastMcpReranker(o)), auto.status);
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
  assert.deepEqual(JSON.parse(output).reranker, {
    name: "none",
    reason: "requires default local models",
  });
});

test("pending load leaves real searches in fusion order until ready and after a scoring failure", async (t) => {
  const { o, auto } = await fixture(t);
  const events: string[] = [];
  const media = Promise.withResolvers<void>();
  const warming = Promise.withResolvers<void>();
  const index = await LocalIndex.open({
    dir: join(o.folder, "index"),
    fields: { group: "string" },
    embedder: Object.assign(new ScriptedEmbedder(), {
      async warm() {
        events.push("words");
      },
      async warmMedia() {
        events.push("media");
        warming.resolve();
        await media.promise;
      },
    }),
    mcpReranker: auto,
  });
  try {
    await index.put([
      { id: "a", markdown: "garden", fields: { group: "first" } },
      { id: "b", markdown: "garden", fields: { group: "other" } },
      { id: "c", markdown: "garden", fields: { group: "other" } },
    ]);
    const find = async () => (await index.find({ words: "garden" })).hits.map((hit) => hit.id);
    const baseline = await find();
    assert.deepEqual(baseline, ["a", "b", "c"]);
    const ready = Promise.withResolvers<Reranker>();
    const launched = Promise.withResolvers<() => void>();
    const loading = withDevice("auto", () =>
      auto.start(o, index, (_, fail) => {
        events.push("gte");
        launched.resolve(fail);
        return { ready: ready.promise, close() {} };
      }),
    );
    await warming.promise;
    assert.deepEqual(events, ["words", "media"]);
    // A previous process scored b first, then a, before this worker launched.
    const resumed = await index.find({ words: "garden", limit: 1, cursor: "1~021" });
    assert.equal(resumed.hits[0]!.id, "a");
    assert.equal(resumed.nextCursor, "2~021");
    assert.deepEqual(await find(), baseline);
    media.resolve();
    const fail = await launched.promise;
    assert.deepEqual(events, ["words", "media", "gte"]);
    const first = await index.find({ words: "garden", limit: 1 });
    assert.deepEqual((await index.status()).reranker, { name: "none", reason: "loading" });
    assert.deepEqual(await find(), baseline);
    let calls = 0;
    ready.resolve(
      rerankerOf(async () => {
        if (++calls <= 3) return [0, 2, 1];
        fail();
        throw Error("out of memory");
      }, LOCAL_RERANK_SETTINGS),
    );
    await loading;
    assert.deepEqual((await index.status()).reranker, { name: manifest.id });
    const next = async (cursor?: string) =>
      (await index.find({ words: "garden", limit: 1, cursor })).hits[0]!.id;
    assert.equal(await next(first.nextCursor), baseline[1]);
    assert.deepEqual(await find(), [baseline[1], baseline[0], baseline[2]]);
    const scored = await index.find({ words: "garden", limit: 1 });
    assert.equal(scored.hits[0]!.id, baseline[1]);
    assert.ok(scored.nextCursor);
    const grouped = { words: "garden", limit: 1, perValue: { field: "group", limit: 1 } };
    const start = await index.find(grouped);
    assert.equal(start.hits[0]!.id, "b");
    assert.ok(start.nextCursor);
    assert.deepEqual(await find(), baseline);
    assert.equal(await next(scored.nextCursor), baseline[0]);
    const end = await index.find({ ...grouped, cursor: start.nextCursor });
    assert.equal(end.hits[0]!.id, "a");
    assert.equal(end.nextCursor, undefined);
    assert.deepEqual(await find(), baseline);
    assert.equal(calls, 4);
    assert.equal((await index.status()).reranker?.name, "none");
  } finally {
    await index.close();
  }
});
