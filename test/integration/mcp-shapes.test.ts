import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GroveIndexError } from "../../src/errors.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("reads a job by id, takes find_public's example as a list, and omits an absent hint", async (t) => {
  const dir = await tempDir("mcp-shapes");
  await writeFile(join(dir, "example.png"), "example");
  const seen: unknown[] = [];
  const server = createMcpServer({
    folder: dir,
    index: async () =>
      ({
        job: async (id: string) => {
          if (id === "unknown") throw new GroveIndexError("not_found", "Unknown job.");
          return { job: id };
        },
      }) as never,
    public: async ({ like }) => {
      seen.push(like);
      return { hits: [], providers: [] } as never;
    },
  });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(near), client.connect(far)]);
  t.after(async () => {
    await client.close();
    await cleanup(dir);
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };

  assert.deepEqual(await call("job", { id: "a" }), { job: "a" });
  assert.deepEqual(await call("job", { id: "unknown" }), {
    error: { code: "not_found", message: "Unknown job.", details: {} },
  });
  await call("find_public", { words: "x", like: [{ file: "example.png" }] });
  assert.deepEqual(seen, [{ image: Buffer.from("example").toString("base64") }]);
});
