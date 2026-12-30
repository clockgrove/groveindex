import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CANARY_TEXT } from "../../src/canary.ts";
import { GroveIndexClient } from "../../src/client.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteClient, RouteFactory, RouteName } from "../../src/hosted/route.ts";
import { createKey, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer } from "../../src/mcp.ts";
import type { Source } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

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

describe("what a search sends to a hosted space", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open(
    route: RouteName,
    vendor: string,
    model: string,
    rec: ReturnType<typeof recording>,
    inputs?: ("text" | "image" | "audio" | "video")[],
    countTokens?: (text: string) => number,
    embedWords?: boolean,
  ) {
    const dir = await tempDir("embed-query");
    dirs.push(dir);
    const embedder = hostedEmbedder(
      {
        route,
        retention: "provider-terms",
        vendor,
        model,
        key: { keyEnv: "K" },
        env: { K: KEY },
        ...(inputs && { inputs }),
        ...(countTokens && { countTokens }),
      },
      { factory: rec.factory },
    );
    const index = await LocalIndex.open({
      dir,
      collection: "c",
      embedder,
      fields: {},
      ...(embedWords !== undefined && { embedWords }),
    });
    locals.push(index);
    return index;
  }

  async function built(embedWords?: boolean) {
    const rec = recording();
    const index = await open(
      "openai",
      "openai",
      "text-embedding-3-large",
      rec,
      undefined,
      undefined,
      embedWords,
    );
    await syncSource(index, textSource(TEXTS));
    rec.reset();
    return { rec, index };
  }

  it("sends nothing with embedQuery false, falls back to full text and names the space", async () => {
    const { rec, index } = await built();
    const r = await index.find({ words: "lantern", embedQuery: false });
    assert.equal(rec.calls.length, 0);
    assert.equal(r.hits[0]?.id, "lantern");
    assert.ok(r.hits[0]?.signals.some((s) => s.signal === "words-fulltext"));
    const space = (await index.describe()).spaces[0]?.id as string;
    assert.deepEqual(r.spacesLeftOut, [{ space, input: "words", reason: "query" }]);
  });

  it("sends the words once for a plain find and leaves nothing out", async () => {
    const { rec, index } = await built();
    const r = await index.find({ words: "lantern" });
    assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
    assert.equal(r.hits[0]?.id, "lantern");
    assert.equal(r.spacesLeftOut, undefined);
  });

  it("sends nothing for a plain find when the index has embedWords false", async () => {
    const { rec, index } = await built(false);
    const space = (await index.describe()).spaces[0]?.id as string;
    const r = await index.find({ words: "lantern" });
    assert.equal(rec.calls.length, 0);
    assert.deepEqual(r.spacesLeftOut, [{ space, input: "words", reason: "setting" }]);
    const asked = await index.find({ words: "lantern", embedQuery: true });
    assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
    assert.equal(asked.spacesLeftOut, undefined);
  });

  it("sends an image example to a hosted space only with embedQuery", async () => {
    const rec = recording();
    const index = await open("cohere", "cohere", "embed-v5.0-pro", rec, ["text", "image"]);
    await syncSource(index, imageSource(["a", "b"]));
    rec.reset();
    const other = Buffer.from("never indexed").toString("base64");
    await assert.rejects(index.find({ like: { image: other } }), { code: "invalid_input" });
    assert.equal(rec.calls.length, 0);
    const known = Buffer.from("a").toString("base64");
    const r = await index.find({ like: { image: known } });
    assert.equal(rec.calls.length, 0);
    assert.equal(r.hits[0]?.id, "a");
  });

  it("sends a plain find's words once over HTTP and names a space left out", async () => {
    const { rec, index } = await built();
    const key = createKey({ scope: "read", label: "t" });
    const server = await startServer({ indexes: [index], keys: [key.entry] });
    try {
      const client = new GroveIndexClient({ url: server.url, key: key.secret, collection: "c" });
      const plain = await client.find({ words: "lantern" });
      assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
      assert.equal(plain.spacesLeftOut, undefined);
      rec.reset();
      const off = await client.find({ words: "lantern", embedQuery: false });
      assert.equal(rec.calls.length, 0);
      assert.deepEqual(
        off.spacesLeftOut?.map((l) => l.reason),
        ["query"],
      );
    } finally {
      await server.close();
    }
  });

  it("sends the words once with embedQuery", async () => {
    const { rec, index } = await built();
    const r = await index.find({ words: "lantern", embedQuery: true });
    assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
    assert.equal(r.hits[0]?.id, "lantern");
  });

  it("the MCP find tool sends the words unless embedQuery is false", async () => {
    const { rec, index } = await built();
    const server = createMcpServer({ folder: ".", index: async () => index as Index });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const tool = (await client.listTools()).tools.find((t) => t.name === "find");
    const flag = ((tool?.inputSchema.properties ?? {}) as Record<string, { description?: string }>)
      .embedQuery;
    assert.match(flag?.description ?? "", /sends nothing to one/);

    await client.callTool({ name: "find", arguments: { words: "lantern" } });
    assert.deepEqual(rec.calls, [{ kind: "text", items: 1 }]);
    rec.reset();
    const off = await client.callTool({
      name: "find",
      arguments: { words: "lantern", embedQuery: false },
    });
    assert.equal(rec.calls.length, 0);
    const left = (off.structuredContent as { spacesLeftOut?: { reason: string }[] }).spacesLeftOut;
    assert.deepEqual(
      left?.map((l) => l.reason),
      ["query"],
    );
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
      for (const args of [
        { words: "lantern", embedQuery: true },
        { words: "lantern", embedQuery: false },
      ]) {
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
    const openai = await open("openai", "openai", "text-embedding-3-large", recording());
    const text = await pendingSource(openai, textSource(TEXTS));
    const space = text.spaces[0];
    assert.deepEqual(space?.units, {
      texts: 3 + 1 /* the canary */,
      images: 0,
      audio: 0,
      video: 0,
      pixels: 0,
      audioS: 0,
      videoS: 0,
    });
    assert.equal(space?.price, "unknown");
    assert.equal(text.price, "unknown");

    const multi = await open("cohere", "cohere", "embed-v5.0-pro", recording());
    const images = await pendingSource(multi, imageSource(["a", "b"]));
    assert.equal(images.spaces[0]?.units?.images, 2);
    // Every document also has a text row, priced per token, and no token counter was given.
    assert.equal(images.spaces[0]?.units?.texts, 1 + 1 /* the canary */);
    assert.equal(images.price, "unknown");

    await syncSource(multi, imageSource(["a", "b"]));
    const idle = await pendingSource(multi, imageSource(["a", "b"]));
    assert.deepEqual(idle.price, { usd: 0 });
    assert.deepEqual(idle.spaces[0]?.price, { usd: 0 });

    const clip = await open("mistral", "mistral", "mistral-multimodal-embed", recording());
    const unknown = await pendingSource(clip, textSource(TEXTS));
    assert.equal(unknown.spaces[0]?.price, "unknown");
    assert.equal(unknown.price, "unknown");
    assert.notEqual(unknown.price, 0);

    const d = await clip.describe();
    assert.equal(d.spaces[0]?.hosted?.prices[0]?.usd, "unknown");
  });
});

/** A PNG header that says `w` by `h`. */
function png(w: number, h: number, tag: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  b[32] = tag;
  return b;
}

function mediaSource(views: { id: string; view: LoadedViewLike }[]): Source {
  return {
    async list() {
      return views.map(({ id }) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.bin`,
        version: "1",
        fields: {},
      }));
    },
    async load(doc) {
      const v = views.find((x) => x.id === doc.id)?.view as LoadedViewLike;
      return { bytes: new TextEncoder().encode(doc.id), views: [v] };
    },
  };
}
type LoadedViewLike = Awaited<ReturnType<Source["load"]>>["views"][number];

describe("pending() prices hosted work from the price table", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
    for (const d of dirs) await cleanup(d);
  });
  async function open(o: {
    route: RouteName;
    vendor: string;
    model: string;
    region?: string;
    retention?: "provider-terms";
    countTokens?: (text: string) => number;
  }) {
    const dir = await tempDir("pending-price");
    dirs.push(dir);
    const embedder = hostedEmbedder(
      { ...o, key: { keyEnv: "K" }, env: { K: KEY } },
      { factory: recording().factory },
    );
    const index = await LocalIndex.open({ dir, collection: "c", embedder, fields: {} });
    locals.push(index);
    return index;
  }
  const words = (t: string) => t.split(" ").length;

  it("prices texts per token with the model's token counter", async () => {
    const index = await open({
      route: "openai",
      retention: "provider-terms",
      vendor: "openai",
      model: "text-embedding-3-large",
      countTokens: words,
    });
    const r = await pendingSource(index, textSource(TEXTS));
    const tokens = Object.values(TEXTS).reduce((n, t) => n + words(t), words(CANARY_TEXT));
    assert.equal(r.spaces[0]?.units?.tokens, tokens);
    // text-embedding-3-large: $0.13 per 1M tokens in src/hosted/prices.json.
    assert.deepEqual(r.spaces[0]?.price, { usd: (tokens / 1e6) * 0.13 });
    assert.deepEqual(r.price, { usd: (tokens / 1e6) * 0.13 });
  });

  it("counts image pixels from their headers and prices each image", async () => {
    const index = await open({
      route: "bedrock",
      retention: "provider-terms",
      vendor: "amazon",
      model: "amazon.nova-2-multimodal-embeddings-v1:0",
      region: "us-east-1",
      countTokens: words,
    });
    const r = await pendingSource(
      index,
      mediaSource([
        { id: "a", view: { view: "", image: png(1000, 500, 1) } },
        { id: "b", view: { view: "", image: png(1000, 1500, 2) } },
      ]),
    );
    const units = r.spaces[0]?.units;
    assert.equal(units?.images, 2);
    assert.equal(units?.pixels, 2_000_000);
    const price = r.spaces[0]?.price as { usd: number };
    // Nova 2: $0.00006 per image and $0.135 per 1M tokens (the text rows).
    const text = ((units?.tokens ?? 0) / 1e6) * 0.135;
    assert.ok(Math.abs(price.usd - (2 * 0.00006 + text)) < 1e-12);
  });

  it("reports audio and video seconds, and unknown where they are unpriced or unmeasured", async () => {
    const index = await open({
      route: "twelvelabs",
      retention: "provider-terms",
      vendor: "twelvelabs",
      model: "marengo3.5",
    });
    const anchored = await pendingSource(
      index,
      mediaSource([
        {
          id: "v",
          view: {
            view: "v",
            kind: "video",
            video: new Uint8Array([1]),
            anchor: { startS: 0, endS: 30 },
          },
        },
        {
          id: "a",
          view: {
            view: "a",
            kind: "audio",
            audio: new Uint8Array([2]),
            anchor: { startS: 5, endS: 15 },
          },
        },
      ]),
    );
    const units = anchored.spaces[0]?.units;
    assert.equal(units?.video, 1);
    assert.equal(units?.videoS, 30);
    assert.equal(units?.audio, 1);
    assert.equal(units?.audioS, 10);
    assert.equal(anchored.spaces[0]?.price, "unknown");

    const bare = await pendingSource(
      index,
      mediaSource([{ id: "w", view: { view: "w", kind: "video", video: new Uint8Array([3]) } }]),
    );
    assert.equal(bare.spaces[0]?.units?.video, 1);
    assert.equal(bare.spaces[0]?.units?.videoS, undefined);
    assert.equal(bare.price, "unknown");
  });
});
