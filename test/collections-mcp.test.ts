import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp.ts";
import { openSurfaceIndex } from "../src/surface.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

let folder: string;

before(async () => {
  folder = await tempDir("collections-mcp");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "a.txt"), "red lantern on a porch");
});

after(() => cleanup(folder));

test("list_collections is a read-only tool that returns the store's collections", async () => {
  const server = createMcpServer({
    folder,
    index: () => openSurfaceIndex({ folder, embedder: "scripted" }),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "list_collections");
    assert.equal(tool?.annotations?.readOnlyHint, true);

    const empty = await client.callTool({ name: "list_collections", arguments: {} });
    assert.deepEqual(empty.structuredContent, { collections: [] });

    const indexed = await client.callTool({ name: "index", arguments: {} });
    assert.notEqual(indexed.isError, true);
    const r = await client.callTool({ name: "list_collections", arguments: {} });
    const { collections } = r.structuredContent as { collections: { name: string }[] };
    assert.deepEqual(
      collections.map((c) => c.name),
      ["default"],
    );
  } finally {
    await client.close();
    await server.close();
  }
});
