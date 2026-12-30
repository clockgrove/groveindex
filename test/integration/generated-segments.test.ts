import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapMarkdown } from "../../src/canonical.ts";
import { main } from "../../src/cli.ts";
import { GroveIndexClient } from "../../src/client.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { createKey, startServer } from "../../src/index.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

let folder: string;
let index: Index;
const moment = { startS: 3, endS: 8 };
const description = "A lantern flickers.";
const speech = "Welcome aboard.";
const summary = "A voyage begins.";

before(async () => {
  folder = await tempDir("generated-segments");
  index = await openSurfaceIndex({ folder, embedder: "scripted" });
  const markdown = [description, speech, summary].join("\n\n");
  const segment = (text: string, anchor: string) => {
    const start = markdown.indexOf(text);
    return { start, end: start + text.length, anchors: [anchor] };
  };
  await index.put({
    id: "film",
    document: {
      ...wrapMarkdown(markdown),
      anchors: [
        { id: "scene", ...moment },
        { id: "overview", section: "Overview" },
      ],
      segments: [
        { ...segment(description, "scene"), source: "generated" },
        segment(speech, "scene"),
        { ...segment(summary, "overview"), source: "generated" },
      ],
    },
  });
});

after(async () => {
  await closeIndex(index);
  await cleanup(folder);
});

it("finds generated words in a scene and an untimed summary", async () => {
  for (const [words, text, anchor] of [
    ["lantern", description, moment],
    ["voyage", summary, { section: ["Overview"] }],
  ] as const) {
    const [hit] = (await index.find({ words, passages: 3 })).hits;
    assert.equal(hit?.id, "film");
    assert.equal(hit.media, "generated");
    assert.equal(hit.text, text);
    assert.deepEqual(hit.anchor, anchor);
    assert.equal(hit.passages?.find((p) => p.text === text)?.media, "generated");
  }
});

it("finds spoken words as transcript at the same moment", async () => {
  const [hit] = (await index.find({ words: "aboard", mode: "keyword" })).hits;
  assert.equal(hit?.media, "transcript");
  assert.equal(hit.text, speech);
  assert.deepEqual(hit.anchor, moment);
});

it("shows the distinction through HTTP, MCP and CLI", async (t) => {
  const key = createKey({ scope: "read", label: "search" });
  const server = await startServer({ indexes: [index], keys: [key.entry] });
  t.after(() => server.close());
  const http = new GroveIndexClient({ url: server.url, key: key.secret });
  const mcp = createMcpServer({ folder, index: async () => index });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), client.connect(b)]);
  t.after(() => client.close());
  process.env.GIDX_TEST_SEGMENTS_KEY = key.secret;
  t.after(() => {
    delete process.env.GIDX_TEST_SEGMENTS_KEY;
  });
  for (const [words, media] of [
    ["lantern", "generated"],
    ["aboard", "transcript"],
  ] as const) {
    const query = { words, mode: "keyword" } as const;
    assert.equal((await http.find(query)).hits[0]?.media, media);
    const result = await client.callTool({ name: "find", arguments: query });
    const content = result.structuredContent;
    assert.ok(content && typeof content === "object" && "hits" in content);
    const { hits } = content;
    assert.ok(Array.isArray(hits));
    assert.equal(hits[0]?.media, media);
    let output = "";
    const code = await main(
      [
        "--folder",
        folder,
        "--server",
        server.url,
        "--server-key-env",
        "GIDX_TEST_SEGMENTS_KEY",
        "find",
        words,
      ],
      {
        stdout: (s) => {
          output += s;
        },
        stderr: (s) => {
          output += s;
        },
      },
    );
    assert.equal(code, 0, output);
    assert.ok(output.includes(`  ${media} 0:03.0–0:08.0`), output);
  }
});
