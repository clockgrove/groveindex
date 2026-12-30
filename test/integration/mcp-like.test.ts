import assert from "node:assert/strict";
import { assertMcpMode } from "../helpers/mcp-mode.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const FILES: Record<string, string> = {
  "lamps/red-lantern.png": "red lantern glowing on a wooden porch",
  "bridge.png": "old stone bridge over a river",
};

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as { type: string; text: string }[];
  return { isError: r.isError === true, text: content[0]?.text ?? "" };
}

for (const mode of ["shared", "direct"] as const)
  describe(`the MCP find tool names an example like (${mode})`, () => {
    const flags = mode === "direct" ? ["--no-shared"] : [];
    let folder: string;
    let client: Client;
    before(async () => {
      folder = await tempDir("mcp-like");
      for (const [path, text] of Object.entries(FILES)) {
        await mkdir(dirname(join(folder, path)), { recursive: true });
        await writeFile(join(folder, path), text);
      }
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
      assert.equal((await call(client, "index", {})).isError, false);
    });
    after(async () => {
      await client?.close();
      await cleanup(folder);
    });

    test("like finds by an indexed document", async () => {
      const r = await call(client, "find", { like: [{ id: "bridge.png" }], limit: 2 });
      assert.equal(r.isError, false, r.text);
      assert.equal(JSON.parse(r.text).hits[0].shared.id, "bridge.png");
    });

    test("examples and example are refused", async () => {
      const found = await call(client, "find", { examples: [{ id: "bridge.png" }] });
      assert.equal(found.isError, true);
      const pub = await call(client, "find_public", {
        words: "x",
        example: { file: "bridge.png" },
      });
      assert.equal(pub.isError, true);
    });
  });
