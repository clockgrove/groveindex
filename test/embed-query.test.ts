import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Index, pendingSource, syncSource } from "../src/contract.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import type { RouteClient, RouteFactory, RouteName } from "../src/hosted/route.ts";
import { LocalIndex } from "../src/local.ts";
import { createMcpServer } from "../src/mcp.ts";
import type { Source } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const KEY = "sk-SECRET-1";
const TEXTS: Record<string, string> = {
  lantern: "red lantern glowing on a wooden porch",
  crystal: "blue crystal cluster inside a dark cave",
  bridge: "old stone bridge over a river",
};

function textSource(texts: Record<string, string>): Source {
  return {
    async list() {
      return Object.entries(texts).map(([id, text]) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.txt`,
        version: text,
        text,
        fields: {},
      }));
    },
    async load() {
      return { bytes: new Uint8Array([1]), views: [] };
    },
  };
}

function imageSource(ids: string[]): Source {
  return {
    async list() {
      return ids.map((id) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.png`,
        version: "1",
        fields: {},
      }));
    },
    async load(doc) {
      const bytes = new TextEncoder().encode(doc.id);
      return { bytes, views: [{ view: "", image: bytes }] };
    },
  };
}

function recording() {
  const calls: { kind: string; items: number }[] = [];
  const state = { fail: false };
  const factory: RouteFactory = (ctx) => {
    const client: RouteClient = {
      async embed(kind, items) {
        calls.push({ kind, items: items.length });
        if (state.fail) throw new Error(`upstream rejected the key ${ctx.key}`);
        return items.map((item, i) => {
          const v = new Array<number>(ctx.dimension).fill(0);
          const seed = typeof item === "string" ? item.length : item.length + i;
          v[seed % ctx.dimension] = 1;
          v[(seed * 7 + 1) % ctx.dimension] = 0.5;
          return v;
        });
      },
    };
    return client;
  };
  return { calls, state, factory, reset: () => calls.splice(0) };
}

describe("a hosted space embeds a query only when asked", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) l.close();
    await cleanup(...dirs);
  });

  async function open(
    route: RouteName,
    vendor: string,
    model: string,
    rec: ReturnType<typeof recording>,
    inputs?: ("text" | "image")[],
  ) {
    const dir = await tempDir("embed-query");
    dirs.push(dir);
    const embedder = hostedEmbedder(
      {
        route,
        vendor,
        model,
        key: { keyEnv: "K" },
        env: { K: KEY },
        ...(inputs && { inputs }),
      },
      { factory: rec.factory },
    );
    const index = await LocalIndex.open({ dir, collection: "c", embedder, fields: {} });
    locals.push(index);
    return index;
  }

  async function built() {
    const rec = recording();
    const index = await open("openai", "openai", "text-embedding-3-small", rec);
    await syncSource(index, textSource(TEXTS));
    rec.reset();
    return { rec, index };
  }

  it("sends nothing without embedQuery and falls back to full text", async () => {
    const { rec, index } = await built();
    const r = await index.find({ words: "lantern" });
    assert.equal(rec.calls.length, 0);
    assert.equal(r.hits[0]?.id, "lantern");
    assert.ok(r.hits[0]?.signals.some((s) => s.signal === "words-fulltext"));
  });

  it("sends the words once with embedQuery", async () => {
    const { rec, index } = await built();
    const r = await index.find({ words: "lantern", embedQuery: true });
    assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
    assert.equal(r.hits[0]?.id, "lantern");
  });

  it("the MCP find tool sends only with embedQuery", async () => {
    const { rec, index } = await built();
    const server = createMcpServer({ folder: ".", index: async () => index as Index });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const tool = (await client.listTools()).tools.find((t) => t.name === "find");
    const flag = ((tool?.inputSchema.properties ?? {}) as Record<string, { description?: string }>)
      .embedQuery;
    assert.match(flag?.description ?? "", /sends it to that service/);

    await client.callTool({ name: "find", arguments: { words: "lantern" } });
    assert.equal(rec.calls.length, 0);
    await client.callTool({ name: "find", arguments: { words: "lantern", embedQuery: true } });
    assert.equal(rec.calls.length, 1);
    await client.close();
  });

  it("never shows the key in errors, describe(), logs or MCP results", async () => {
    const { rec, index } = await built();
    const server = createMcpServer({ folder: ".", index: async () => index as Index });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      mock.method(console, m, () => {}),
    );
    const seen: string[] = [];
    try {
      rec.state.fail = true;
      const direct = await index.find({ words: "lantern", embedQuery: true }).then(
        () => assert.fail("expected a rejection"),
        (e: Error & { details?: unknown }) => e,
      );
      seen.push(String(direct.message), JSON.stringify(direct.details ?? {}), String(direct.stack));
      for (const args of [{ words: "lantern", embedQuery: true }, { words: "lantern" }]) {
        const r = await client.callTool({ name: "find", arguments: args });
        seen.push(JSON.stringify(r));
      }
      assert.equal(JSON.parse(seen[4] ?? "{}").isError, undefined);
      seen.push(JSON.stringify(await index.describe()));
      seen.push(JSON.stringify(await client.callTool({ name: "status", arguments: {} })));
      for (const l of logs) for (const c of l.mock.calls) seen.push(JSON.stringify(c.arguments));
    } finally {
      for (const l of logs) l.mock.restore();
      await client.close();
    }
    assert.match(seen[3] ?? "", /isError/);
    assert.match(seen[0] ?? "", /redacted/);
    for (const text of seen) assert.equal(text.includes(KEY), false);
    const d = await index.describe();
    assert.equal(d.spaces[0]?.hosted?.keyEnv, "K");
    assert.equal(d.spaces[0]?.hosted?.prices[0]?.unit, "1M tokens");
  });

  it("reports units and a price in pending, unknown where none is published", async () => {
    const openai = await open("openai", "openai", "text-embedding-3-small", recording());
    const text = await pendingSource(openai, textSource(TEXTS));
    const space = text.spaces[0];
    assert.deepEqual(space?.units, {
      texts: 3,
      images: 0,
      audioSeconds: 0,
      videoSeconds: 0,
    });
    assert.equal(space?.units?.tokens, undefined);
    assert.equal(space?.price, "unknown");
    assert.equal(text.price, "unknown");

    const titan = await open("bedrock", "amazon", "amazon.titan-embed-image-v1", recording());
    const images = await pendingSource(titan, imageSource(["a", "b"]));
    assert.equal(images.spaces[0]?.units?.images, 2);
    // Every document also has a text row, and text is priced per token, which pending never counts.
    assert.equal(images.spaces[0]?.units?.texts, 1);
    assert.equal(images.price, "unknown");

    await syncSource(titan, imageSource(["a", "b"]));
    const idle = await pendingSource(titan, imageSource(["a", "b"]));
    assert.deepEqual(idle.price, { usd: 0 });
    assert.deepEqual(idle.spaces[0]?.price, { usd: 0 });

    const clip = await open("jina", "jina", "jina-clip-v2", recording());
    const unknown = await pendingSource(clip, textSource(TEXTS));
    assert.equal(unknown.spaces[0]?.price, "unknown");
    assert.equal(unknown.price, "unknown");
    assert.notEqual(unknown.price, 0);

    const d = await clip.describe();
    assert.equal(d.spaces[0]?.hosted?.prices[0]?.usd, "unknown");
  });
});
