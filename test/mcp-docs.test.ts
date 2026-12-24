import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("describes every tool and input, and docs/mcp.md lists them and no others", async (t) => {
  const dir = await tempDir("mcp-docs");
  t.after(() => cleanup(dir));
  const server = createMcpServer({
    folder: dir,
    state: dir,
    index: async () => assert.fail("no tool is called"),
    setup: async () => assert.fail("no tool is called"),
    web: {},
    readsFiles: true,
    public: async () => assert.fail("no tool is called"),
    savePublic: async () => assert.fail("no tool is called"),
  });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(near), client.connect(far)]);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  for (const { name, description, inputSchema } of tools) {
    assert.ok(description, name);
    for (const [input, schema] of Object.entries(inputSchema.properties ?? {}))
      assert.ok((schema as { description?: string }).description, `${name} ${input}`);
  }
  const text = await readFile(join(import.meta.dirname, "../docs/mcp.md"), "utf8");
  const section = text.split("\n## Tools\n")[1]!.split("\n## ")[0]!;
  const listed = [...section.matchAll(/^\| `(\w+)` +\| (.*?) +\|/gm)].map(([, name, inputs]) => [
    name,
    [...inputs!.matchAll(/`(\w+)\??`/g)].map((m) => m[1]).sort(),
  ]);
  const actual = tools.map(({ name, inputSchema }) => [
    name,
    Object.keys(inputSchema.properties ?? {}).sort(),
  ]);
  const byName = (a: unknown[], b: unknown[]) => (String(a[0]) < String(b[0]) ? -1 : 1);
  assert.deepEqual(listed.sort(byName), actual.sort(byName));
});
