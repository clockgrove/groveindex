import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import { GroveIndexError } from "../../src/errors.ts";
import { hostedEmbedder, textRequests } from "../../src/hosted/embedder.ts";
import { operate, Operation } from "../../src/telemetry.ts";
import {
  HttpStatusError,
  rateLimitedFrom,
  type RouteClient,
  type RouteContext,
  type RouteCost,
  type RouteFactory,
} from "../../src/hosted/route.ts";

const KEY = "sk-secret-0123456789";
const env = { HOSTED_KEY: KEY };
const base = {
  route: "openai",
  retention: "provider-terms" as const,
  vendor: "openai",
  model: "text-embedding-3-large",
  key: { keyEnv: "HOSTED_KEY" },
  env,
} as const;

function fake(embed: RouteClient["embed"]) {
  const seen: RouteContext[] = [];
  const factory: RouteFactory = (ctx) => {
    seen.push(ctx);
    return { embed };
  };
  return { factory, seen };
}
const vec = (n: number, v = 3) => Array.from({ length: n }, () => v);

const rejection = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as GroveIndexError;
  }
  assert.fail("expected a rejection");
};

describe("a hosted embedder", () => {
  it("fails credential_missing before any client is built", async () => {
    let built = 0;
    const factory: RouteFactory = () => {
      built++;
      return { embed: async () => [] };
    };
    for (const e of [{}, { HOSTED_KEY: "" }]) {
      assert.throws(
        () => hostedEmbedder({ ...base, env: e }, { factory }),
        (err: GroveIndexError) =>
          err.code === "credential_missing" && err.details.keyEnv === "HOSTED_KEY",
      );
    }
    assert.equal(built, 0);
  });

  it("never shows its key", async () => {
    const { factory } = fake(async () => [vec(3072)]);
    const e = hostedEmbedder(base, { factory });
    await e.embedTexts(["a"]);
    for (const s of [
      JSON.stringify(e),
      Object.keys(e).join(),
      inspect(e, { depth: 9, showHidden: true }),
      JSON.stringify(Object.getOwnPropertyNames(e)),
    ]) {
      assert.ok(!s.includes(KEY), s);
    }
    assert.deepEqual(e.hosted, {
      route: "openai",
      retention: "provider-terms" as const,
      vendor: "openai",
      model: "text-embedding-3-large",
      keyEnv: "HOSTED_KEY",
      inputs: ["text"],
    });
  });

  it("refuses a vector that is not all numbers, also from a job", async () => {
    for (const wrong of [null, "1", Number.NaN]) {
      const vector = [...vec(3071), wrong] as number[];
      const e = hostedEmbedder(base, { factory: fake(async () => [vector]).factory });
      await assert.rejects(e.embedTexts(["a"]), { code: "remote_failed" });
    }
    const factory: RouteFactory = () => ({
      embed: async () => [],
      jobs: {
        submit: async () => "job",
        poll: async () => ({
          status: "ready",
          segments: [{ vector: [...vec(511), null] as number[] }],
        }),
      },
    });
    const vendor = "twelvelabs";
    const e = hostedEmbedder({ ...base, route: vendor, vendor, model: "marengo3.5" }, { factory });
    await assert.rejects(e.jobs!.poll("job"), { code: "remote_failed" });
  });

  it("has id, revision, dimension and paid from the catalog", () => {
    const e = hostedEmbedder(base, { factory: fake(async () => []).factory });
    assert.equal(e.id, "openai/openai/text-embedding-3-large");
    assert.equal(e.revision, "text-embedding-3-large+d3072+float32");
    assert.equal(e.dimension, 3072);
    assert.equal(e.paid, true);
    const g = hostedEmbedder(
      {
        ...base,
        route: "gateway",
        vendor: "google",
        model: "gemini-embedding-2",
        dimension: 768,
      },
      { factory: fake(async () => []).factory },
    );
    assert.equal(g.id, "gateway/google/gemini-embedding-2");
    assert.equal(g.revision, "gemini-embedding-2+d768+float32");
    assert.throws(() => hostedEmbedder({ ...base, dimension: 99 }), { code: "invalid_input" });
    assert.throws(() => hostedEmbedder({ ...base, model: "unheard-of" }), {
      code: "invalid_input",
    });
  });

  it("offers image and video methods only for the inputs it takes", () => {
    const f = fake(async () => []).factory;
    const t = hostedEmbedder(base, { factory: f });
    assert.equal(t.embedImages, undefined);
    const m = hostedEmbedder(
      { ...base, route: "twelvelabs", vendor: "twelvelabs", model: "marengo3.5" },
      { factory: f },
    );
    assert.deepEqual(m.inputs, ["text", "image", "audio", "video"]);
    assert.equal(typeof m.embedVideo, "function");
    assert.equal(typeof m.embedAudio, "function");
  });

  it("builds the client lazily with the key and the route's base URL", async () => {
    const { factory, seen } = fake(async (_k, items) => items.map(() => vec(3072)));
    const e = hostedEmbedder(base, { factory });
    assert.equal(seen.length, 0);
    await e.embedTexts(["a"]);
    await e.embedTexts(["b"]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.key, KEY);
    assert.equal(seen[0]?.baseUrl, "https://api.openai.com/v1");
  });

  it("splits batches at the route's limit and normalises", async () => {
    const sizes: number[] = [];
    const { factory } = fake(async (_k, items) => {
      sizes.push(items.length);
      return items.map(() => vec(1024));
    });
    const e = hostedEmbedder(
      { ...base, route: "cohere", vendor: "cohere", model: "embed-v5.0-pro", dimension: 1024 },
      { factory },
    );
    const out = await e.embedTexts(Array.from({ length: 200 }, (_, i) => `t${i}`));
    assert.deepEqual(sizes, [96, 96, 8]);
    assert.equal(out.length, 200);
    assert.ok(out[0] instanceof Float32Array);
    assert.ok(Math.abs(Math.hypot(...(out[0] as Float32Array)) - 1) < 1e-6);
    const b = hostedEmbedder(
      {
        ...base,
        route: "bedrock",
        retention: "provider-terms" as const,
        vendor: "amazon",
        model: "amazon.nova-2-multimodal-embeddings-v1:0",
        dimension: 1024,
        region: "us-east-1",
      },
      {
        factory: fake(async (_k, items) => (sizes.push(items.length), items.map(() => vec(1024))))
          .factory,
      },
    );
    sizes.length = 0;
    await b.embedTexts(["a", "b", "c"]);
    assert.deepEqual(sizes, [1, 1, 1]);
  });

  it("tallies what the route's responses reported", async () => {
    const cohere = {
      ...base,
      route: "cohere",
      retention: "provider-terms" as const,
      vendor: "cohere",
      model: "embed-v5.0-pro",
      dimension: 1024,
    } as const;
    const recording =
      (cost: RouteCost): RouteFactory =>
      (ctx) => ({
        embed: async (_k, items) => {
          ctx.record?.(cost);
          return items.map(() => vec(1024));
        },
      });
    const idle = hostedEmbedder(cohere, { factory: recording({}) });
    assert.deepEqual(idle.spent(), { requests: 0, usd: 0, billedUnits: {} });

    const priced = hostedEmbedder(cohere, { factory: recording({ usd: 0.0001 }) });
    await priced.embedTexts(Array.from({ length: 100 }, (_, i) => `t${i}`));
    const s = priced.spent();
    assert.equal(s.requests, 2);
    assert.ok(typeof s.usd === "number" && Math.abs(s.usd - 0.0002) < 1e-12);
    assert.deepEqual(s.billedUnits, {});

    const billed = hostedEmbedder(cohere, {
      factory: recording({ billedUnits: { inputTokens: 5, imageTokens: 3 } }),
    });
    await billed.embedTexts(["a"]);
    await billed.embedTexts(["b"]);
    assert.deepEqual(billed.spent(), {
      requests: 2,
      usd: "unknown",
      billedUnits: { inputTokens: 10, imageTokens: 6 },
    });
    billed.spent().billedUnits.inputTokens = 0;
    assert.equal(billed.spent().billedUnits.inputTokens, 10);

    const [cost, unknown] = [new Operation(), new Operation()];
    await operate(cost, () => priced.embedTexts(["a"]));
    await operate(unknown, () => billed.embedTexts(["a"]));
    assert.deepEqual(cost.usage.price, { usd: 0.0001 });
    assert.equal(unknown.usage.price, "unknown");
  });

  it("does not count a batch that failed", async () => {
    const e = hostedEmbedder(base, {
      factory: fake(async () => {
        throw new Error("down");
      }).factory,
    });
    await rejection(e.embedTexts(["a"]));
    assert.deepEqual(e.spent(), { requests: 0, usd: 0, billedUnits: {} });
  });

  it("fails embedder_changed when a vector is not the configured dimension", async () => {
    const e = hostedEmbedder(base, { factory: fake(async () => [vec(1024)]).factory });
    const err = await rejection(e.embedTexts(["a"]));
    assert.equal(err.code, "embedder_changed");
    assert.deepEqual(err.details, { expected: 3072, got: 1024 });
  });

  it("surfaces a 429 as rate_limited with retryAfterMs", async () => {
    const e = hostedEmbedder(base, {
      factory: fake(async () => {
        throw Object.assign(new Error("Too Many Requests"), {
          statusCode: 429,
          responseHeaders: { "retry-after": "7" },
        });
      }).factory,
    });
    const err = await rejection(e.embedTexts(["a"]));
    assert.equal(err.code, "rate_limited");
    assert.equal(err.details.retryAfterMs, 7000);
  });

  it("scrubs the key from other failures and keeps no raw cause", async () => {
    const e = hostedEmbedder(base, {
      factory: fake(async () => {
        throw new Error(`401 for Bearer ${KEY}`, { cause: new Error(KEY) });
      }).factory,
    });
    const err = await rejection(e.embedTexts(["a"]));
    assert.equal(err.code, "remote_failed");
    assert.ok(err.message.includes("[redacted]"));
    assert.equal(err.cause, undefined);
    assert.ok(!JSON.stringify(err.details).includes(KEY));
    assert.ok(!inspect(err, { depth: 9 }).includes(KEY));
    const own = hostedEmbedder(base, {
      factory: fake(async () => {
        throw new GroveIndexError("invalid_input", `bad ${KEY}`, { details: { k: KEY } });
      }).factory,
    });
    const e2 = await rejection(own.embedTexts(["a"]));
    assert.equal(e2.code, "invalid_input");
    assert.ok(!inspect(e2, { depth: 9 }).includes(KEY));
  });

  it("loads a real route lazily, sending only through the injected fetch", async () => {
    const seen: string[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push(req.url);
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { object: "embedding", embedding: Array.from({ length: 1024 }, () => 1), index: 0 },
          ],
          model: "voyage-4",
          usage: { total_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const e = hostedEmbedder({
      ...base,
      route: "voyage",
      retention: "provider-terms" as const,
      vendor: "voyage",
      model: "voyage-4",
      fetch: fetchFn,
    });
    assert.equal(seen.length, 0);
    await e.embedTexts(["a"]);
    assert.equal(seen.length, 1);
  });
});

describe("rateLimitedFrom", () => {
  it("reads 429 from common error shapes", () => {
    assert.equal(rateLimitedFrom({ status: 429 })?.details.retryAfterMs, undefined);
    assert.equal(rateLimitedFrom({ status: 429 })?.code, "rate_limited");
    assert.equal(
      rateLimitedFrom({ response: { status: 429, headers: { "retry-after-ms": "250" } } })?.details
        .retryAfterMs,
      250,
    );
    assert.equal(
      rateLimitedFrom({ lastError: { statusCode: 429, responseHeaders: { "retry-after": "2" } } })
        ?.details.retryAfterMs,
      2000,
    );
    assert.equal(rateLimitedFrom({ status: 500 }), undefined);
    assert.equal(rateLimitedFrom(new Error("x")), undefined);
    const h = new HttpStatusError(429, new Headers({ "Retry-After": "3" }));
    assert.equal(rateLimitedFrom(h)?.details.retryAfterMs, 3000);
  });
});

describe("retention", () => {
  const direct = [
    ["openai", "openai", "text-embedding-3-large"],
    ["google", "google", "gemini-embedding-2"],
    ["cohere", "cohere", "embed-v5.0-pro"],
    ["voyage", "voyage", "voyage-4"],
    ["jina", "jina", "jina-embeddings-v4"],
    ["mistral", "mistral", "mistral-embed"],
    ["twelvelabs", "twelvelabs", "marengo3.5"],
    ["bedrock", "amazon", "amazon.nova-2-multimodal-embeddings-v1:0"],
  ] as const;

  for (const [route, vendor, model] of direct) {
    it(`refuses the ${route} route without retention "provider-terms", naming the option`, () => {
      const key = route === "bedrock" ? { profile: "p" } : { keyEnv: "HOSTED_KEY" };
      const options = { route, vendor, model, dimension: 1024, key, env, region: "us-east-1" };
      for (const retention of [undefined, "zero" as const]) {
        assert.throws(
          () => hostedEmbedder({ ...options, ...(retention ? { retention } : {}) }),
          (e: unknown) =>
            e instanceof GroveIndexError &&
            e.code === "invalid_input" &&
            e.message.includes("retention") &&
            e.message.includes(route),
        );
      }
    });
  }

  it('defaults to "zero" on gateway and openrouter and reports it', () => {
    for (const route of ["gateway", "openrouter"] as const) {
      const e = hostedEmbedder(
        { ...base, route, vendor: "openai", model: "text-embedding-3-large", retention: undefined },
        { factory: fake(async () => []).factory },
      );
      assert.equal(e.hosted.retention, "zero");
    }
  });

  it("passes the retention to the route", async () => {
    const f = fake(async () => [new Array(3072).fill(0).map((_, i) => (i === 0 ? 1 : 0))]);
    await hostedEmbedder(base, { factory: f.factory }).embedTexts(["a"]);
    assert.equal(f.seen[0]?.retention, "provider-terms");
  });

  it("refuses a value that is neither", () => {
    assert.throws(
      () => hostedEmbedder({ ...base, retention: "none" as never }),
      (e: unknown) =>
        e instanceof GroveIndexError &&
        e.code === "invalid_input" &&
        e.message.includes('retention must be "zero" or "provider-terms"'),
    );
  });
});

it("a request takes as many texts as the model's token limit by the caller's counter, and by their bytes without one", async () => {
  const texts = Array.from({ length: 1000 }, (_, i) => `passage ${i} ${"harbour ".repeat(48)}`);
  const words = (text: string) => text.trim().split(" ").length;
  const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(bytes > 300_000);
  const requests = async (countTokens?: (text: string) => number) => {
    const sizes: number[] = [];
    const factory: RouteFactory = (ctx) => ({
      async embed(_kind, items) {
        sizes.push(items.length);
        return items.map(() => new Array<number>(ctx.dimension).fill(1));
      },
    });
    const embedder = hostedEmbedder({ ...base, ...(countTokens && { countTokens }) }, { factory });
    await embedder.embedTexts(texts);
    // What a job sends together goes by the same rule.
    assert.equal(textRequests(embedder)!.first(texts), sizes[0]);
    return sizes;
  };
  assert.deepEqual(await requests(words), [1000]);
  assert.equal((await requests()).length, 2);
  // The limit holds by the counter too: 300 texts of 1,000 tokens each.
  assert.deepEqual(await requests(() => 1000), [300, 300, 300, 100]);
  // One that cannot count leaves it to the bytes.
  assert.equal((await requests(() => Number.NaN)).length, 2);
});
