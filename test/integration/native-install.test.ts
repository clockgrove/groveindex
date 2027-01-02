import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build, main } from "../../src/cli.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { chooseSpeech } from "../../src/speech.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("missing LanceDB stops setup, explains index and library failures and appears in both status tools", async (t) => {
  const dir = await tempDir("missing-lance");
  cleanupLast(t, dir);
  // Let LanceDB's actual loader run with only its optional platform package unavailable.
  let binding = "";
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("@lancedb/lancedb-")) {
        binding = specifier;
        throw Object.assign(new Error(`Cannot find module '${specifier}'`), {
          code: "MODULE_NOT_FOUND",
        });
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const args = [
    "--folder",
    dir,
    "--models",
    dir,
    "--state",
    dir,
    "--embedder",
    "scripted",
    "--json",
  ];
  let output = "";
  const write = (line: string) => {
    output += line;
  };
  const io = { stdout: write, stderr: write };
  const program = build(io, async () => assert.fail("setup started the installer"));
  const failure = await program
    .parseAsync([...args, "setup"], { from: "user" })
    .catch((e: unknown) => e);
  assert.ok(failure instanceof GroveIndexError);
  assert.match(binding, /^@lancedb\/lancedb-/);
  const part = `LanceDB (${binding})`;
  const hint =
    "Run `npm install -g @clockgrove/groveindex` for a global install or `npm install @clockgrove/groveindex` in your project.";
  const error = {
    code: "native_missing",
    message: `${part} is missing. Its download probably failed.`,
    hint,
    details: { part },
  };
  assert.equal(failure.code, error.code);
  assert.equal(failure.message, error.message);
  assert.equal(failure.hint, hint);
  await assert.rejects(LanceStore.open(dir, { fields: {}, embedders: [] }), (e) => {
    assert.ok(e instanceof GroveIndexError);
    assert.equal(e.code, error.code);
    assert.equal(e.message, error.message);
    assert.equal(e.hint, hint);
    return true;
  });
  assert.equal(await main([...args, "index"], io), 1, output);
  assert.deepEqual(JSON.parse(output), { error });
  output = "";
  assert.equal(await main([...args, "status"], io), 0, output);
  const status = { missingNative: [part], hint };
  assert.deepEqual(JSON.parse(output), {
    ...status,
    reranker: { name: "none", reason: "local index unavailable" },
  });
  output = "";
  assert.equal(await main(["--folder", dir, "status"], io), 0, output);
  assert.equal(output, `${part}: missing\n${hint}\nMCP reranker: none (local index unavailable)\n`);
  const server = createMcpServer({ folder: dir, index: async () => assert.fail("opened index") });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  const result = await client.callTool({ name: "status", arguments: {} });
  assert.deepEqual(result.structuredContent, status);
});

test("only Parakeet setup needs the Sherpa binding", async (t) => {
  const models = await tempDir("missing-sherpa");
  cleanupLast(t, models);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("sherpa-onnx-") && specifier.endsWith("/sherpa-onnx.node"))
        throw Object.assign(new Error("Sherpa binding missing"), { code: "MODULE_NOT_FOUND" });
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const installing = new Error("reached installer");
  const setup = (...args: string[]) =>
    build({ stdout: () => {}, stderr: () => {} }, async () => {
      throw installing;
    }).parseAsync(["setup", "--models", models, ...args], { from: "user" });
  await assert.rejects(setup(), installing);
  await assert.rejects(setup("--speech", "parakeet-tdt-0.6b-v3"), { code: "native_missing" });
  await chooseSpeech(models, "parakeet-tdt-0.6b-v3");
  await assert.rejects(setup(), { code: "native_missing" });
  await assert.rejects(setup("--no-cuda"), { code: "native_missing" });
  await assert.rejects(setup("--speech", "whisper-large-v3-turbo"), installing);
});
