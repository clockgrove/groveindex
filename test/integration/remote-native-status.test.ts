import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("stdio MCP status uses the remote index when the client lacks LanceDB", async (t) => {
  const dir = await tempDir("remote-native");
  cleanupLast(t, dir);
  const server = await startServer({ store: { dir }, embedder: "scripted", keys });
  t.after(() => server.close());
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(name, context, next) {
        if (name.startsWith("@lancedb/lancedb-"))
          throw Object.assign(new Error(name), { code: "MODULE_NOT_FOUND" });
        return next(name, context);
      }
    });
  `;
  const client = new Client({ name: "test", version: "0" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        "src/cli.ts",
        "mcp",
        "--server",
        server.url,
        "--server-key-env",
        "TEST_SERVER_KEY",
        "--folder",
        dir,
        "--state",
        dir,
        "--embedder",
        "scripted",
      ],
      env: { TEST_SERVER_KEY: bearer },
    }),
  );
  const result = await client.callTool({ name: "status", arguments: {} });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  const status = result.structuredContent;
  assert.ok(status && typeof status === "object");
  assert.partialDeepStrictEqual(status, { backend: "server", documents: 0 });
  assert.ok(!Object.hasOwn(status, "missingNative"));
});
