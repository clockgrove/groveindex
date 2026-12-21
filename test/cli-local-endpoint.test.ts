import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { main } from "../src/cli.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spokenWav } from "./helpers/wav.ts";

async function cli(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

test("local text flags require a model, local media and explicit consent for public hosts", async () => {
  const endpoint = [
    "--text-url",
    "https://example.org/v1",
    "--text-model",
    "test",
    "--text-dimension",
    "2",
  ];
  for (const flags of [
    ["--text-model", "test"],
    ["--text-key-env", "KEY"],
    endpoint,
    [...endpoint, "--allow-public-text", "--space", "other"],
    [...endpoint, "--allow-public-text", "--remote", "http://localhost"],
  ]) {
    const result = await cli("status", "--json", ...flags);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error.code, "invalid_input");
  }
});

test("CLI indexes passages and transcripts, embeds words, and reports the recorded model through status and MCP", async (t) => {
  const folder = await tempDir("cli-endpoint");
  const state = await tempDir("cli-endpoint-state");
  t.after(() => cleanup(state));
  t.after(() => cleanup(folder));
  await writeFile(join(folder, "note.md"), "# Notes\n\nWater lilies\n");
  await writeFile(join(folder, "talk.wav"), spokenWav("rushing stream"));
  await writeFile(join(folder, "bridge.png"), "stone bridge");
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const { input } = (await json(req)) as { input: string[] };
    calls.push(...input);
    const data = input.map((text, index) => ({
      index,
      embedding: text.includes("stream") ? [1, 0] : [0, 1],
    }));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `127.0.0.1:${address.port}`;
  const flags = [
    "--folder",
    folder,
    "--state",
    state,
    "--embedder",
    "scripted",
    "--text-url",
    `http://${host}/v1`,
    "--text-dimension",
    "2",
    "--text-model",
    "first",
  ];
  const run = async (...args: string[]) => {
    const result = await cli(...args, ...flags);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(JSON.parse(await run("index", "--json")).written, 3);
  assert.ok(
    calls.some((text) => text.includes("Water lilies")),
    JSON.stringify(calls),
  );
  assert.ok(
    calls.some((text) => text.includes("rushing stream")),
    JSON.stringify(calls),
  );
  assert.ok(!calls.includes("stone bridge"));
  calls.length = 0;
  const words = JSON.parse(await run("find", "stream", "--json"));
  assert.deepEqual(calls, ["stream"]);
  assert.equal(words.hits[0].id, "talk.wav");
  const expected = { host, model: "first", dimension: 2, local: true };
  const status = JSON.parse(await run("status", "--json"));
  assert.deepEqual(status.localEndpoint, expected);
  assert.equal(status.retention, undefined);
  assert.ok((await run("status")).includes(`local text: ${host} first (2 dimensions)`));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, "../src/cli.ts"), "mcp", ...flags],
      env: process.env as Record<string, string>,
      stderr: "ignore",
    }),
  );
  try {
    const result = await client.callTool({ name: "status", arguments: {} });
    assert.ok(result.structuredContent && typeof result.structuredContent === "object");
    assert.ok("localEndpoint" in result.structuredContent);
    assert.deepEqual(result.structuredContent.localEndpoint, expected);
  } finally {
    await client.close();
  }
  flags[flags.length - 1] = "second";
  const changed = await cli("index", "--json", ...flags);
  assert.equal(changed.code, 1);
  assert.equal(JSON.parse(changed.stderr).error.code, "embedder_changed");
  assert.deepEqual(calls, ["stream"]);
  await run("index", "--rebuild");
  assert.deepEqual(JSON.parse(await run("status", "--json")).localEndpoint, {
    ...expected,
    model: "second",
  });
});
