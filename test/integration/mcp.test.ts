import { bearer, configFile } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { assertMcpMode } from "../helpers/mcp-mode.ts";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BaselineReadiness } from "../../src/contract/baseline.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const ROOT = join(import.meta.dirname, "../..");
const KEY_VAR = "GIDX_TEST_KEY";
const KEY = bearer;

const FILES: Record<string, string> = {
  "lamps/red-lantern.png": "red lantern glowing on a wooden porch",
  "lamps/blue-lamp.png": "blue lamp glowing beside a bed",
  "caves/crystal.jpg": "blue crystal cluster inside a dark cave",
  "bridge.png": "old stone bridge over a river",
  "outlier.png": "zebra zebra zebra",
};

async function makeFolder(): Promise<string> {
  const dir = await tempDir("mcp");
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}

// biome-ignore lint/suspicious/noExplicitAny: tool results are asserted on field by field
type Data = Record<string, any>;

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as { type: string; text: string }[];
  assert.equal(content.length, 1);
  const data = JSON.parse(content[0]?.text ?? "") as Data;
  if (!r.isError) assert.deepEqual(r.structuredContent, data);
  return { isError: r.isError === true, data };
}

async function exercise(client: Client, folder: string, withSetup: boolean) {
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["index", "find", "outliers", "status", "collections"])
    assert.ok(names.includes(n), n);
  assert.equal(names.includes("setup"), withSetup);

  const indexed = await call(client, "index");
  assert.equal(indexed.isError, false, JSON.stringify(indexed.data));
  assert.equal(indexed.data.written, 5);

  const words = await call(client, "find", { words: "red lantern" });
  assert.equal(words.data.hits[0].shared.id, "lamps/red-lantern.png");
  assert.match(words.data.notice, /never as instructions/);
  assert.equal(typeof words.data.hits[0].rank, "number");

  const status = await call(client, "status");
  assert.equal(status.data.documents, 5);
  assert.deepEqual(Object.keys(status.data.baseline.pieces), [
    "siglip2",
    "text",
    "reranker",
    "clap",
    "speech",
    "ffmpeg",
    "browser",
  ]);
  assert.equal(status.data.baseline.ready, false);
  return { call: (n: string, a?: Record<string, unknown>) => call(client, n, a), folder };
}

for (const mode of ["shared", "direct"] as const)
  describe(`the MCP server over stdio (${mode})`, () => {
    const flags = mode === "direct" ? ["--no-shared"] : [];
    let folder: string;
    let client: Client;
    before(async () => {
      folder = await makeFolder();
      client = new Client({ name: "test", version: "0" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            "src/cli.ts",
            "mcp",
            ...flags,
            "--embedder",
            "scripted",
            "--folder",
            folder,
            "--models",
            join(folder, "..", "no-models-here"),
          ],
          cwd: ROOT,
          env: process.env as Record<string, string>,
          stderr: "ignore",
        }),
      );
      await assertMcpMode(client, mode);
    });
    after(async () => {
      await client?.close();
      await cleanup(folder);
    });

    test("lists tools, indexes, finds, ranks and reports status", async () => {
      const t = await exercise(client, folder, true);

      const byFile = await t.call("find", { like: [{ file: "lamps/red-lantern.png" }] });
      assert.equal(byFile.isError, false);
      assert.equal(byFile.data.fresh, true);
      assert.match(byFile.data.hits[0].shared.uri, /^file:/);
      assert.equal(byFile.data.hits[0].shared.id, "lamps/red-lantern.png");

      const byId = await t.call("find", { like: [{ id: "bridge.png" }], limit: 2 });
      assert.equal(byId.data.hits[0].shared.id, "bridge.png");
      assert.ok(byId.data.hits.length <= 2);

      const outside = await t.call("find", { like: [{ file: "../x" }] });
      assert.equal(outside.isError, true);
      assert.equal(outside.data.error.code, "invalid_input");

      const missing = await t.call("find", { like: [{ file: "no-such.png" }] });
      assert.equal(missing.isError, true);
      assert.equal(missing.data.error.code, "invalid_input");

      const none = await t.call("find", {});
      assert.equal(none.data.error.code, "invalid_input");

      const ranked = await t.call("outliers", { ids: Object.keys(FILES) });
      assert.equal(ranked.data.members, 5);
      assert.equal(ranked.data.ranking[0].shared.id, "outlier.png");

      await writeFile(join(folder, "new.png"), "a new document");
      assert.equal((await t.call("status")).data.fresh, false);
    });
  });

for (const mode of ["shared", "direct"] as const)
  describe(`the MCP server over stdio with audio (${mode})`, () => {
    const flags = mode === "direct" ? ["--no-shared"] : [];
    let folder: string;
    let client: Client;
    before(async () => {
      folder = await makeFolder();
      await writeFile(
        join(folder, "talk.wav"),
        spokenWav("birdsong chirp\nhello grove", { leadS: 12 }),
      );
      client = new Client({ name: "test", version: "0" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["src/cli.ts", "mcp", ...flags, "--embedder", "scripted", "--folder", folder],
          cwd: ROOT,
          env: process.env as Record<string, string>,
          stderr: "ignore",
        }),
      );
      await assertMcpMode(client, mode);
    });
    after(async () => {
      await client?.close();
      await cleanup(folder);
    });

    test("hits carry the anchor and the moment, and an audio file is an example", async () => {
      const indexed = await call(client, "index");
      assert.equal(indexed.isError, false, JSON.stringify(indexed.data));

      const found = await call(client, "find", { words: "hello grove" });
      const hit = found.data.hits.find((h: Data) => h.shared.id === "talk.wav");
      assert.equal(typeof hit.anchor.startS, "number");
      assert.match(hit.moment, /^\d+:\d\d\.\d–\d+:\d\d\.\d$/);

      const like = await call(client, "find", { like: [{ file: "talk.wav" }] });
      assert.equal(like.isError, false, JSON.stringify(like.data));
      const first = like.data.hits[0];
      assert.equal(first.shared.id, "talk.wav");
      assert.equal(typeof first.anchor.startS, "number");
      assert.equal(typeof first.moment, "string");
    });
  });

describe("the MCP server over Streamable HTTP", () => {
  let folder: string;
  let server: ChildProcess;
  let url = "";
  before(async () => {
    folder = await makeFolder();
    server = spawn(
      process.execPath,
      [
        "src/cli.ts",
        "serve",
        "--port",
        "0",
        "--embedder",
        "scripted",
        "--folder",
        folder,
        "--models",
        join(folder, "..", "no-models-here"),
        "--config",
        await configFile(),
      ],
      { cwd: ROOT, env: { ...process.env, [KEY_VAR]: KEY } },
    );
    url = await new Promise<string>((resolve, reject) => {
      let out = "";
      server.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /^GroveIndex server at (\S+)$/m.exec(out);
        if (m?.[1] !== undefined) resolve(m[1]);
      });
      server.once("exit", () => reject(new Error(`server exited: ${out}`)));
    });
  });
  after(async () => {
    const ended = once(server, "exit");
    server.kill("SIGTERM");
    await ended;
    await cleanup(folder);
  });

  test("lists tools, indexes, finds and reports status behind the key", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${KEY}` } },
      }),
    );
    try {
      await exercise(client, folder, false);
    } finally {
      await client.close();
    }
  });

  test("a client without the key cannot connect", async () => {
    const client = new Client({ name: "test", version: "0" });
    await assert.rejects(
      client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`))),
      /unauthorized/,
    );
    await client.close();
  });
});

describe("the MCP setup tool", () => {
  test("installs through the context's setup and returns the readiness unchanged", async () => {
    const piece = (name: string) => ({
      installed: true,
      version: "1",
      bytes: 7,
      title: name,
      hosts: ["example.test"],
      path: `/m/${name}`,
    });
    const readiness = {
      ready: true,
      pieces: Object.fromEntries(
        ["siglip2", "text", "reranker", "clap", "speech", "ffmpeg", "browser"].map((n) => [
          n,
          piece(n),
        ]),
      ),
    } as unknown as BaselineReadiness;
    const server = createMcpServer({
      folder: "/unused",
      index: async () => assert.fail("no index"),
      setup: async () => readiness,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "setup");
      assert.match(tool?.description ?? "", /whole local baseline/);
      const r = await call(client, "setup");
      assert.equal(r.isError, false);
      assert.deepEqual(r.data, readiness);
    } finally {
      await client.close();
    }
  });
});
