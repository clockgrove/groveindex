import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "../../src/cli.ts";
import { currentDevice, modelSession, recordProvider } from "../../src/device.ts";
import { withDevice } from "../../src/index.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("CLI and MCP status show recorded providers and honor scoped device choices", async (t) => {
  const folder = await tempDir("device-status");
  const models = await tempDir("device-models");
  cleanupLast(t, folder, models);
  const original = process.env.GROVEINDEX_DEVICE;
  t.after(() => {
    if (original === undefined) delete process.env.GROVEINDEX_DEVICE;
    else process.env.GROVEINDEX_DEVICE = original;
  });
  process.env.GROVEINDEX_DEVICE = "auto";
  const args = [
    "--folder",
    folder,
    "--state",
    models,
    "--models",
    models,
    "--embedder",
    "scripted",
  ];
  let output = "";
  let device: string | undefined;
  const invoke = async (...options: string[]) => {
    output = "";
    return main([...args, ...options], {
      stdout: (text) => {
        output += text;
        device = currentDevice();
      },
      stderr: (text) => {
        output += text;
      },
    });
  };
  assert.equal(await invoke("--device", "cpu", "index"), 0, output);
  assert.equal(device, "cpu");
  assert.equal(currentDevice(), "auto");
  assert.equal(await invoke("status", "--device", "invalid"), 1);
  assert.match(output, /--device/);
  await withDevice("cpu", () => modelSession(models, "text", async (provider) => provider).ready());
  for (const key of ["parakeet", "silero"] as const) {
    await modelSession(models, key, async (provider) => provider, {
      platform: "darwin",
      arch: "arm64",
    }).run((provider) => assert.equal(provider, "coreml"));
  }
  await recordProvider(models, "cohere", "cpu");
  const providers = {
    cohere: "cpu",
    siglip2: null,
    clap: null,
    text: "cpu",
    reranker: null,
    whisper: null,
    parakeet: "coreml (requested, unverified)",
    silero: "coreml (requested, unverified)",
  };
  process.env.GROVEINDEX_DEVICE = "cpu";
  assert.equal(await invoke("status", "--device", "auto", "--json"), 0, output);
  assert.equal(device, "auto");
  assert.deepEqual(JSON.parse(output).providers, providers);
  assert.equal(await invoke("status"), 0, output);
  assert.equal(device, "cpu");
  assert.match(output, /^speech model: Cohere Transcribe 2\.0 Nano$/m);
  assert.match(output, /^provider cohere: cpu$/m);
  assert.match(output, /provider text: cpu/);
  assert.match(output, /provider clap: unknown/);
  assert.match(output, /provider parakeet: coreml \(requested, unverified\)/);
  assert.match(output, /provider silero: coreml \(requested, unverified\)/);

  const index = await openSurfaceIndex({ folder, models, embedder: "scripted" });
  t.after(() => closeIndex(index));
  const server = withDevice("auto", () =>
    createMcpServer({
      folder,
      state: models,
      models,
      index: async () => {
        assert.equal(currentDevice(), "auto");
        return index;
      },
    }),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  const status = await client.callTool({ name: "status", arguments: {} });
  assert.partialDeepStrictEqual(status.structuredContent, {
    baseline: { pieces: { speech: { title: "Cohere Transcribe 2.0 Nano" } } },
  });
  assert.deepEqual((status.structuredContent as { providers: unknown }).providers, providers);
});
