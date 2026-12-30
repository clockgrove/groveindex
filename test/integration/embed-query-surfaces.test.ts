import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build, main } from "../../src/cli.ts";
import { GroveIndexClient } from "../../src/client.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { createKey, startServer } from "../../src/index.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { readSettings } from "../../src/serve-settings.ts";
import { closeIndex, openSurfaceIndex, type SurfaceOptions } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const KEY_VAR = "GIDX_TEST_SURFACE_KEY";
const EMBEDDER = "jina/jina/jina-embeddings-v4";
const DOCS: Record<string, string> = {
  "lantern.md": "red lantern glowing on a wooden porch",
  "crystal.md": "blue crystal cluster inside a dark cave",
};

describe("a hosted embedder embeds a search's words unless told not to, on every surface", () => {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  let folder: string;
  let dir: string;
  const hosted = ["--embedder", EMBEDDER, "--embedder-key-env", KEY_VAR, "--allow-retention"];

  before(async () => {
    process.env[KEY_VAR] = "sk-surface-test";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith("https://api.jina.ai/")) return realFetch(url, init);
      const body = JSON.parse(String(init?.body)) as {
        input: { text?: string }[];
        dimensions: number;
      };
      const data = body.input.map((item, index) => {
        sent.push(item.text ?? "");
        const embedding = new Array<number>(body.dimensions).fill(0);
        embedding[(item.text ?? "").length % body.dimensions] = 1;
        return { index, embedding };
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    dir = await tempDir("embed-query-surfaces");
    folder = join(dir, "docs");
    await mkdir(folder);
    for (const [name, text] of Object.entries(DOCS)) await writeFile(join(folder, name), text);
    const indexed = await gidx(["index", ...hosted]);
    assert.equal(indexed.code, 0, indexed.stderr);
  });
  after(async () => {
    globalThis.fetch = realFetch;
    delete process.env[KEY_VAR];
    await cleanup(dir);
  });

  async function gidx(args: string[]) {
    let stdout = "";
    let stderr = "";
    const code = await main([...args, "--folder", folder], {
      stdout: (t) => (stdout += t),
      stderr: (t) => (stderr += t),
    });
    return { code, stdout, stderr };
  }

  const open = (embedWords?: boolean) =>
    openSurfaceIndex({
      folder,
      embedder: hostedEmbedder(
        {
          route: "jina",
          retention: "provider-terms",
          vendor: "jina",
          model: "jina-embeddings-v4",
          key: { keyEnv: KEY_VAR },
          env: process.env,
        },
        {},
      ),
      ...(embedWords !== undefined && { embedWords }),
    });

  it("gidx find sends the words", async () => {
    sent.length = 0;
    const r = await gidx(["find", "red", "lantern", ...hosted, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(sent.includes("red lantern"), JSON.stringify(sent));
    assert.equal(JSON.parse(r.stdout).spacesLeftOut, undefined);
  });

  it("gidx --no-embed-words find sends nothing and prints a note naming the space", async () => {
    sent.length = 0;
    const r = await gidx(["--no-embed-words", "find", "red", "lantern", ...hosted]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sent.length, 0);
    assert.match(r.stdout, /^note: \S+ left out of the words \(setting\)$/m);
  });

  it("gidx find --no-embed-query sends nothing and --json names the space", async () => {
    sent.length = 0;
    const r = await gidx(["find", "red", "lantern", "--no-embed-query", ...hosted, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sent.length, 0);
    const left = JSON.parse(r.stdout).spacesLeftOut as { input: string; reason: string }[];
    assert.deepEqual(
      left.map((l) => [l.input, l.reason]),
      [["words", "query"]],
    );
  });

  it("the MCP find tool sends the words, and with embedQuery false names the space", async () => {
    const index = await open();
    try {
      const server = createMcpServer({ folder, index: async () => index as Index });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(a), client.connect(b)]);
      sent.length = 0;
      await client.callTool({ name: "find", arguments: { words: "red lantern" } });
      assert.deepEqual(sent, ["red lantern"]);
      sent.length = 0;
      const off = await client.callTool({
        name: "find",
        arguments: { words: "red lantern", embedQuery: false },
      });
      assert.equal(sent.length, 0);
      const left = (off.structuredContent as { spacesLeftOut?: { reason: string }[] })
        .spacesLeftOut;
      assert.deepEqual(
        left?.map((l) => l.reason),
        ["query"],
      );
      await client.close();
    } finally {
      await closeIndex(index);
    }
  });

  it("GROVEINDEX_EMBED_WORDS=false sets embedWords to false", () => {
    const program = build({ stdout: () => {}, stderr: () => {} });
    const serve = program.commands.find((c) => c.name() === "serve")!;
    readSettings(serve, { GROVEINDEX_EMBED_WORDS: "false" });
    assert.equal(program.getOptionValue("embedWords"), false);
    const other = build({ stdout: () => {}, stderr: () => {} });
    readSettings(other.commands.find((c) => c.name() === "serve")!, {
      GROVEINDEX_EMBED_WORDS: "true",
    });
    assert.equal(other.getOptionValue("embedWords"), true);
  });

  it("a server whose index has embedWords false sends nothing for a plain find, and names the space", async () => {
    const index = await open(false);
    const key = createKey({ scope: "read", label: "t" });
    const server = await startServer({ indexes: [index], keys: [key.entry] });
    try {
      const client = new GroveIndexClient({ url: server.url, key: key.secret });
      sent.length = 0;
      const plain = await client.find({ words: "red lantern" });
      assert.equal(sent.length, 0);
      assert.deepEqual(
        plain.spacesLeftOut?.map((l) => l.reason),
        ["setting"],
      );
      await client.find({ words: "red lantern", embedQuery: true });
      assert.deepEqual(sent, ["red lantern"]);
    } finally {
      await server.close();
      await closeIndex(index);
    }
  });

  it("gidx --server --no-embed-words find asks the server to send nothing, and names the space", async () => {
    const index = await open();
    const key = createKey({ scope: "read", label: "t" });
    const server = await startServer({ indexes: [index], keys: [key.entry] });
    process.env.GIDX_TEST_SERVER_KEY = key.secret;
    try {
      const remote = ["--server", server.url, "--server-key-env", "GIDX_TEST_SERVER_KEY"];
      sent.length = 0;
      const off = await gidx([...remote, "--no-embed-words", "find", "red", "lantern"]);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(sent.length, 0);
      assert.match(off.stdout, /^note: \S+ left out of the words \(query\)$/m);
      const on = await gidx([...remote, "find", "red", "lantern"]);
      assert.equal(on.code, 0, on.stderr);
      assert.deepEqual(sent, ["red lantern"]);
    } finally {
      delete process.env.GIDX_TEST_SERVER_KEY;
      await server.close();
      await closeIndex(index);
    }
  });
});

it("refuses the bundled reranker beside hosted vectors and with a server", async () => {
  const space = hostedEmbedder(
    {
      route: "jina",
      retention: "provider-terms",
      vendor: "jina",
      model: "jina-embeddings-v4",
      key: { keyEnv: "K" },
      env: { K: "k" },
    },
    {},
  );
  const folder = await tempDir("bundled-reranker");
  try {
    for (const [o, message] of [
      [{ embedder: space }, /only with the local models/],
      [{ spaces: [space] }, /only with the local models/],
      [{ server: "http://127.0.0.1:9" }, /applies to a local index/],
    ] as [Partial<SurfaceOptions>, RegExp][])
      await assert.rejects(openSurfaceIndex({ folder, reranker: "bundled", ...o }), {
        code: "invalid_input",
        message,
      });
  } finally {
    await cleanup(folder);
  }
});
