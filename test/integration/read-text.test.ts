import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Index } from "../../src/contract/index-interface.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { plainDocument } from "../../src/canonical.ts";
import { passages } from "../../src/passages.ts";
import { joinText } from "../../src/search-page.ts";
import type { Row } from "../../src/store.ts";
import { closeIndex, indexFolder, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const PARTS = Array.from(
  { length: 8 },
  (_, i) =>
    `## Part ${i}\n\n${`Clause ${i} binds the harbour and its many boats, all of them. `.repeat(50).trim()}`,
);
const LONG = ["# Contract", ...PARTS].join("\n\n");

let folder: string;
let state: string;
let index: Index;
let client: Client;

before(async () => {
  folder = await tempDir("read-text");
  state = await tempDir("read-text-state");
  await writeFile(join(folder, "long.md"), LONG);
  await writeFile(join(folder, "short.md"), "A granite tower.");
  index = await openSurfaceIndex({ folder, embedder: "scripted" });
  await indexFolder(index, folder, { state });
  const server = createMcpServer({ folder, state, index: async () => index });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

after(async () => {
  await client.close();
  await closeIndex(index);
  await cleanup(folder, state);
});

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { text: string }[];
  if (!result.isError) return result.structuredContent;
  try {
    return JSON.parse(content!.text);
  } catch {
    return { refused: content!.text };
  }
}

it("get returns the whole text, also in parts", async () => {
  const whole = await index.get({ id: "long.md", text: { limit: 200_000 } });
  assert.deepEqual(whole?.text, { content: LONG, offset: 0, length: LONG.length });
  let joined = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const { text }: { text?: { content: string; nextOffset?: number } } = (await index.get({
      id: "long.md",
      text: { offset, limit: 7_001 },
    }))!;
    joined += text!.content;
    offset = text!.nextOffset;
  }
  assert.equal(joined, LONG);
  assert.ok(!("text" in (await index.get({ id: "long.md" }))!));
  const past = await index.get({ id: "short.md", text: { offset: 999 } });
  assert.equal(past?.text?.content, "");
});

it("documentText is the text of a converted file, not its name", async () => {
  const { hits } = await index.find({ words: "harbour", include: ["documentText"] });
  assert.equal(hits.find((hit) => hit.id === "long.md")?.documentText, LONG);
});

it("read shows the text around a hit's passage", async () => {
  const { hits } = await call("find", { words: "Clause 5 binds", mode: "keyword", limit: 1 });
  const { view, shared } = hits[0];
  const read = await call("get", { id: "long.md", view, limit: 4_000 });
  assert.match(read.shared.text, /Clause 5 binds/);
  assert.ok(read.offset > 0 && read.shared.text.length === 4_000);
  assert.equal(LONG.slice(read.offset, read.offset + 4_000), read.shared.text);
  assert.ok(read.shared.text.includes(shared.text));
  assert.equal(read.length, LONG.length);
  assert.equal(read.nextOffset, read.offset + 4_000);
});

it("read names what it cannot find", async () => {
  assert.equal((await call("get", { id: "none" })).error.code, "not_found");
  assert.equal((await call("get", { id: "long.md", view: "none" })).error.code, "not_found");
  const both = await call("get", { id: "long.md", view: "m0", offset: 3 });
  assert.equal(both.error.code, "invalid_input");
});

it("get returns only what its filter lets through", async () => {
  const filter = [{ field: "name", op: "=" as const, value: "short.md" }];
  assert.equal(await index.get({ id: "long.md", filter, text: {} }), null);
});

it("find over MCP pages, and lists passages", async () => {
  const first = await call("find", { words: "granite harbour", limit: 1, passages: 2 });
  assert.equal(first.hits.length, 1);
  assert.ok(first.hits[0].shared.passages.length >= 1);
  const second = await call("find", {
    words: "granite harbour",
    limit: 1,
    passages: 2,
    cursor: first.nextCursor,
  });
  assert.notEqual(second.hits[0].shared.id, first.hits[0].shared.id);
});

it("find over MCP brings the text around the matches unless told not to", async () => {
  const context = async (args: object) =>
    (await call("find", { words: "clause harbour", ...args })).hits.find(
      (hit: { shared: { id: string } }) => hit.shared.id === "long.md",
    ).shared.context as { text: string; offset: number }[] | undefined;
  const size = (pieces?: { text: string }[]) =>
    (pieces ?? []).reduce((n, { text }) => n + text.length, 0);
  const usual = await context({});
  assert.ok(size(usual) > 1000 && size(usual) <= 8000);
  const [piece] = usual!;
  const read = await call("get", { id: "long.md", offset: piece!.offset, limit: 100 });
  assert.equal(read.shared.text, piece!.text.slice(0, 100));
  const less = size(await context({ context: 500 }));
  assert.ok(less > 0 && less <= 500);
  assert.equal(await context({ context: 0 }), undefined);
});

it("every tool refuses an argument it does not know, by name", async () => {
  for (const { name, inputSchema } of (await client.listTools()).tools) {
    assert.equal(inputSchema.additionalProperties, false, name);
    assert.match((await call(name, { colour: 1 })).refused, /colour/, name);
  }
});

it("overlapping passages join to the text they were cut from", () => {
  const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
  const model = { window: 256, count: (s: string) => s.length };
  const rows = passages(plainDocument(text), [], model).map(
    ({ plain }) => ({ key: "", tree: "", path: "", text: plain }) as Row,
  );
  assert.ok(rows.length > 5);
  assert.equal(joinText(rows, true).text, text);
});
