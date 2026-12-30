import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATALOG } from "../../src/hosted/catalog.ts";
import { PRICES, priceOf, pricesFor } from "../../src/hosted/prices.ts";
import type { RouteName } from "../../src/hosted/route.ts";

const HOSTS: Record<RouteName, string[]> = {
  openai: ["openai.com"],
  google: ["ai.google.dev"],
  mistral: ["mistral.ai"],
  cloudflare: ["developers.cloudflare.com", "ai.google.dev", "openai.com"],
  cohere: ["cohere.com"],
  voyage: ["voyageai.com"],
  jina: ["jina.ai"],
  bedrock: ["aws.amazon.com"],
  twelvelabs: ["twelvelabs.io"],
  gateway: ["vercel.com"],
  openrouter: ["openrouter.ai"],
};
const none = { texts: 0, images: 0, audio: 0, video: 0 };

describe("the price table", () => {
  it("matches Workers AI contexts, vector sizes and prices per million input tokens", () => {
    const models = CATALOG.filter((c) => c.route === "cloudflare" && c.vendorPath === undefined);
    const cases = [
      ["baai", "bge-small-en-v1.5", 384, 512, 0.0202],
      ["baai", "bge-base-en-v1.5", 768, 512, 0.0666],
      ["baai", "bge-large-en-v1.5", 1024, 512, 0.204],
      ["baai", "bge-m3", 1024, 60000, 0.0118],
      ["pfnet", "plamo-embedding-1b", 2048, 4096, 0.0186],
      ["qwen", "qwen3-embedding-0.6b", 1024, 8192, 0.0118],
      ["google", "embeddinggemma-2", 768, 8192, 0.0017],
    ] as const;
    assert.equal(models.length, cases.length);
    for (const [vendor, model, dims, context, usd] of cases) {
      const row = models.find((c) => c.vendor === vendor && c.model === model);
      assert.ok(row, model);
      const gemma = model === "embeddinggemma-2";
      const inputs = gemma ? ["text", "image", "audio", "video"] : ["text"];
      assert.equal(row.contextTokens, context);
      assert.equal(row.dims, dims);
      assert.deepEqual(row.allowedDims, gemma ? [dims, 128, 256, 512] : [dims]);
      assert.deepEqual(row.inputs, inputs);
      const prices = pricesFor("cloudflare", vendor, model);
      assert.equal(prices.length, inputs.length);
      for (const input of inputs) {
        const price = prices.find((p) => p.input === input);
        assert.equal(price?.unit, "1M tokens");
        assert.equal(price?.usd, usd);
      }
    }
  });

  it("has a row for every catalog model and every input it takes", () => {
    for (const c of CATALOG) {
      const rows = pricesFor(c.route, c.vendor, c.model);
      assert.ok(rows.length > 0, `${c.route}/${c.vendor}/${c.model}`);
      for (const i of c.inputs) {
        if (c.route === "gateway" || c.route === "openrouter" || c.inputs.includes(i)) {
          assert.ok(
            rows.some((r) => r.input === i),
            `${c.model} ${i}`,
          );
        }
      }
    }
  });

  it("prices the multimodal and newer models it names", () => {
    for (const [route, vendor, model, inputs] of [
      ["cloudflare", "qwen", "qwen3-embedding-0.6b", ["text"]],
      ["cloudflare", "google", "embeddinggemma-2", ["text", "image", "audio", "video"]],
      ["google", "google", "gemini-embedding-2", ["text", "image", "audio", "video"]],
      ["cohere", "cohere", "embed-v5.0-pro", ["text", "image"]],
      ["cohere", "cohere", "embed-v5.0-fast", ["text", "image"]],
      ["voyage", "voyage", "voyage-multimodal-3.5", ["text", "image"]],
      ["voyage", "voyage", "voyage-4", ["text"]],
      ["gateway", "openai", "text-embedding-3-large", ["text"]],
      ["gateway", "google", "gemini-embedding-2", ["text"]],
      ["openrouter", "cohere", "embed-5-pro", ["text", "image"]],
    ] as const) {
      const rows = pricesFor(route, vendor, model);
      for (const i of inputs)
        assert.ok(
          rows.some((r) => r.input === i),
          `${model} ${i}`,
        );
    }
  });

  it("pins a provider on every openrouter model and prices it from OpenRouter's API", () => {
    const rows = CATALOG.filter((c) => c.route === "openrouter");
    assert.ok(rows.length > 0);
    for (const c of rows) assert.ok(c.provider, `${c.vendor}/${c.model}`);
    for (const r of PRICES.filter((p) => p.route === "openrouter")) {
      assert.equal(r.source, "https://openrouter.ai/api/v1/embeddings/models");
    }
  });

  it("has no row for a model outside the catalog, and a source on the route's host", () => {
    for (const r of PRICES) {
      assert.ok(
        CATALOG.some((c) => c.route === r.route && c.vendor === r.vendor && c.model === r.model),
      );
      const host = new URL(r.source).hostname;
      assert.ok(
        HOSTS[r.route].some((h) => host === h || host.endsWith(`.${h}`)),
        `${r.model}: ${r.source}`,
      );
      assert.ok(r.usd === "unknown" || (typeof r.usd === "number" && r.usd >= 0));
      assert.ok(!("read" in r) && !("date" in r));
    }
  });

  it("prices a request from the table", () => {
    const qwen = pricesFor("cloudflare", "qwen", "qwen3-embedding-0.6b");
    assert.deepEqual(priceOf({ ...none, texts: 1, tokens: 1000 }, qwen), { usd: 0.0000118 });
    assert.equal(priceOf({ ...none, texts: 1 }, qwen), "unknown");
    const rows = pricesFor("openai", "openai", "text-embedding-3-large");
    const p = priceOf({ ...none, texts: 10, tokens: 500_000 }, rows);
    assert.ok(p !== "unknown" && Math.abs(p.usd - 0.065) < 1e-12);
    const nova = pricesFor("bedrock", "amazon", "amazon.nova-2-multimodal-embeddings-v1:0");
    const q = priceOf({ ...none, texts: 1, tokens: 1000, images: 5 }, nova);
    assert.ok(q !== "unknown" && Math.abs(q.usd - (0.000135 + 5 * 0.00006)) < 1e-12);
    const perPixel = [
      {
        ...pricesFor("voyage", "voyage", "voyage-multimodal-3.5").find((r) => r.input === "image")!,
        usd: 0.0006,
      },
    ];
    const v = priceOf({ ...none, images: 2, pixels: 2_000_000 }, perPixel);
    assert.ok(v !== "unknown" && Math.abs(v.usd - 0.0012) < 1e-12);
  });

  it("prices no work at zero", () => {
    assert.deepEqual(priceOf(none, []), { usd: 0 });
  });

  it("reports an unknown price as unknown, never zero", () => {
    const mm = pricesFor("mistral", "mistral", "mistral-multimodal-embed");
    assert.equal(priceOf({ ...none, texts: 1, tokens: 10 }, mm), "unknown");
    assert.equal(priceOf({ ...none, images: 1 }, mm), "unknown");
    const jina = pricesFor("jina", "jina", "jina-embeddings-v4");
    assert.equal(priceOf({ ...none, images: 1 }, jina), "unknown");
    const tl = pricesFor("twelvelabs", "twelvelabs", "marengo3.5");
    assert.equal(priceOf({ ...none, videoS: 30 }, tl), "unknown");
  });

  it("reports unknown for work with no row or no measure", () => {
    const rows = pricesFor("openai", "openai", "text-embedding-3-large");
    assert.equal(priceOf({ ...none, texts: 1 }, rows), "unknown");
    assert.equal(priceOf({ ...none, images: 1 }, rows), "unknown");
    assert.equal(priceOf({ ...none, audioS: 1 }, rows), "unknown");
    const perMinute = [
      {
        ...pricesFor("twelvelabs", "twelvelabs", "marengo3.5").find((r) => r.input === "video")!,
        usd: 0.05,
      },
    ];
    assert.equal(priceOf({ ...none, video: 1 }, perMinute), "unknown");
    assert.deepEqual(priceOf({ ...none, video: 1, videoS: 120 }, perMinute), { usd: 0.1 });
  });
});
