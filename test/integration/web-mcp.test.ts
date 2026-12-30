import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer, type McpContext } from "../../src/mcp.ts";
import { openClient } from "../helpers/client.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { SURFACE_FIELDS } from "../../src/surface.ts";
import { ScriptedCapture } from "../../src/web/scripted-capture.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { serveWeb, type WebFixture } from "../helpers/web.ts";

const KEY = bearer;
// biome-ignore lint/suspicious/noExplicitAny: tool results are asserted on field by field
type Data = Record<string, any>;

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><section><p>${body} ${"Lorem ipsum dolor sit amet. ".repeat(12)}</p></section></article></body></html>`;

let web: WebFixture;
const dirs: string[] = [];
before(async () => {
  web = await serveWeb({
    "/tides": { html: page("Harbour tides", "Low water at dawn."), etag: '"t1"' },
    "/orchards": { html: page("Apple orchards", "Cider apples ripen late."), etag: '"o1"' },
  });
});
after(async () => {
  await web.close();
  await cleanup(...dirs);
});

async function connect(ctx: McpContext): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  // The sandbox that a server reads pages in needs Linux and a user other than root.
  await createMcpServer(ctx, { sandbox: false }).connect(a);
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(b);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Data> {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as { text: string }[];
  const data = JSON.parse(content[0]?.text ?? "{}") as Data;
  assert.notEqual(r.isError, true, JSON.stringify(data));
  return data;
}

async function exercise(open: () => Promise<GroveIndexClient | LocalIndex>) {
  const state = await tempDir("web-mcp-state");
  dirs.push(state);
  const capture = new ScriptedCapture();
  const index = await open();
  const client = await connect({
    folder: state,
    index: async () => index,
    web: { state, capture: () => capture },
  });
  try {
    const urls = [web.url("/tides"), web.url("/orchards")];
    const first = await call(client, "index", { urls });
    assert.equal(first.written, 2);
    const found = await call(client, "find", { words: "low water at dawn" });
    assert.equal(found.hits[0]?.shared.id, web.url("/tides"));

    const captured = capture.captured.length;
    const again = await call(client, "index", { urls });
    assert.equal(again.written, 0);
    assert.equal(capture.captured.length, captured);

    web.sitemap.on = true;
    try {
      const viaSitemap = await call(client, "index", { sitemap: web.url("/sitemap.xml") });
      assert.equal(viaSitemap.written, 0);
      assert.deepEqual(viaSitemap.skipped, []);
    } finally {
      web.sitemap.on = false;
    }
  } finally {
    await client.close();
  }
  return index;
}

describe("the index tool with urls and sitemap", () => {
  test("ignoreRobots without an address leaves the folder unindexed", async () => {
    const folder = await tempDir("web-mcp-folder");
    const dir = await tempDir("web-mcp-index");
    dirs.push(folder, dir);
    await writeFile(join(folder, "tides.png"), "Low water at dawn.");
    const index = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(),
      fields: SURFACE_FIELDS,
    });
    const client = await connect({
      folder,
      state: join(dir, "state"),
      index: async () => index,
      web: {},
    });
    try {
      const result = await client.callTool({ name: "index", arguments: { ignoreRobots: true } });
      assert.equal((await index.status()).documents, 0);
      assert.equal(result.isError, true);
      const content = result.content as { text: string }[];
      const { error } = JSON.parse(content[0]?.text ?? "{}");
      assert.equal(error.code, "invalid_input", error.message);
      assert.equal(error.message, "ignoreRobots needs urls or sitemap.");
      assert.equal((await call(client, "index", { ignoreRobots: false })).written, 1);
    } finally {
      await client.close();
      await index.close();
    }
  });

  test("on a local index", async () => {
    const dir = await tempDir("web-mcp-local");
    dirs.push(dir);
    const index = await exercise(() =>
      LocalIndex.open({
        dir: join(dir, "index"),
        embedder: new ScriptedEmbedder(),
        fields: SURFACE_FIELDS,
      }),
    );
    await (index as LocalIndex).close();
  });

  test("on a remote index", async () => {
    const dir = await tempDir("web-mcp-remote");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir: join(dir, "index"),
      embedder: new ScriptedEmbedder(),
      fields: SURFACE_FIELDS,
    });
    const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
    process.env.GIDX_WEB_MCP_KEY = KEY;
    try {
      await exercise(() =>
        openClient({
          url: server.url,
          keyVariable: "GIDX_WEB_MCP_KEY",
          collection: "default",
        }),
      );
    } finally {
      await server.close();
      await local.close();
    }
  });

  test("without web the input schema has no urls", async () => {
    const client = await connect({ folder: ".", index: async () => assert.fail("not opened") });
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "index");
      const properties = Object.keys(tool?.inputSchema.properties ?? {});
      for (const name of ["urls", "sitemap", "ignoreRobots"]) {
        assert.ok(!properties.includes(name), `${name} is offered without web`);
      }
    } finally {
      await client.close();
    }
  });
});
