import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { catalogModel, ROUTES } from "../../src/hosted/catalog.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteName } from "../../src/hosted/route.ts";

const SENTINEL = "sentinel-default-key-999";
const DEFAULT_VARS = [
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "MISTRAL_API_KEY",
  "AI_GATEWAY_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "VERCEL_OIDC_TOKEN",
];
const KEY = "sk-secret-123";

interface Seen {
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const vec = (dim: number, seed: number) =>
  Array.from({ length: dim }, (_, i) => ((i + seed) % 7) + 1);

interface Case {
  route: RouteName;
  vendor: string;
  model: string;
  dim: number;
  limit: number;
  host: string;
  region?: string;
  /** Number of inputs in one request body, and the recorded response for it. */
  count: (body: Record<string, unknown>) => number;
  respond: (n: number, dim: number) => unknown;
}

const dataShape = (n: number, dim: number) => ({
  object: "list",
  data: Array.from({ length: n }, (_, i) => ({
    object: "embedding",
    index: i,
    embedding: vec(dim, i),
  })),
  usage: { prompt_tokens: n, total_tokens: n },
});
const inputCount = (b: Record<string, unknown>) => (b.input as unknown[]).length;

const CASES: Case[] = [
  {
    route: "gateway",
    vendor: "openai",
    model: "text-embedding-3-large",
    dim: 1024,
    limit: 2048,
    host: "ai-gateway.vercel.sh",
    count: (b) => (b.values as unknown[]).length,
    respond: (n, dim) => ({
      embeddings: Array.from({ length: n }, (_, i) => vec(dim, i)),
      usage: { tokens: n },
    }),
  },
  {
    route: "openai",
    vendor: "openai",
    model: "text-embedding-3-large",
    dim: 256,
    limit: 2048,
    host: "api.openai.com",
    count: inputCount,
    respond: dataShape,
  },
  {
    route: "google",
    vendor: "google",
    model: "gemini-embedding-2",
    dim: 768,
    limit: 100,
    host: "generativelanguage.googleapis.com",
    count: (b) => (b.requests as unknown[]).length,
    respond: (n, dim) => ({
      embeddings: Array.from({ length: n }, (_, i) => ({ values: vec(dim, i) })),
    }),
  },
];

function recorder(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req ? req.url : String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? req?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const raw = init?.body ?? (req ? await req.text() : "{}");
    const entry = { url, headers, body: JSON.parse(String(raw)) };
    seen.push(entry);
    return respond(entry);
  };
  return { seen, fn };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

describe("hosted embedders through the AI SDK routes", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const v of DEFAULT_VARS) {
      saved[v] = process.env[v];
      process.env[v] = SENTINEL;
    }
  });
  afterEach(() => {
    for (const v of DEFAULT_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  for (const c of CASES) {
    const make = (fetchFn: typeof fetch) =>
      hostedEmbedder({
        route: c.route,
        retention: c.route === "gateway" ? "zero" : "provider-terms",
        vendor: c.vendor,
        model: c.model,
        dimension: c.dim,
        key: { keyEnv: "TEST_KEY" },
        env: { TEST_KEY: KEY },
        fetch: fetchFn,
        ...(c.region ? { region: c.region } : {}),
      });

    describe(c.route, () => {
      it("sends the configured key to the right host, splits batches and normalises", async () => {
        const rec = recorder((s) => json(c.respond(c.count(s.body), c.dim)));
        const texts = Array.from({ length: c.limit * 2 + 1 }, (_, i) => `text ${i}`);
        const out = await make(rec.fn).embedTexts(texts.slice(0, Math.min(texts.length, 65)));
        const sent = Math.min(texts.length, 65);
        const expectedCalls = Math.ceil(sent / c.limit);
        assert.equal(rec.seen.length, expectedCalls);
        assert.equal(out.length, sent);
        for (const v of out) {
          assert.equal(v.length, c.dim);
          assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-5);
        }
        for (const s of rec.seen) {
          assert.equal(s.url.host, c.host);
          const wire = `${s.url.href}\n${JSON.stringify(s.headers)}`;
          assert.ok(wire.includes(KEY), "the keyEnv value is on the wire");
          assert.ok(!wire.includes(SENTINEL), "no default key variable is read");
          assert.ok(!/AWS4-HMAC/.test(wire), "no SigV4 signing");
        }
      });

      it("refuses the media kinds the model does not take before any request", async () => {
        const rec = recorder(() => json({}));
        const factory = (await import("../../src/hosted/routes/ai-sdk.ts"))[c.route as "gateway"];
        const client = factory({
          key: KEY,
          retention: c.route === "gateway" ? "zero" : "provider-terms",
          vendor: c.vendor,
          model: c.model,
          dimension: c.dim,
          baseUrl: ROUTES[c.route].baseUrl,
          fetch: rec.fn,
          region: "eu-west-1",
        });
        const takes = catalogModel(c.route, c.vendor, c.model)?.inputs ?? [];
        for (const kind of (["image", "audio", "video"] as const).filter(
          (k) => !takes.includes(k),
        )) {
          await assert.rejects(
            client.embed(kind, [new Uint8Array([1])]),
            (e: unknown) => (e as { code: string }).code === "invalid_input",
          );
        }
        assert.equal(rec.seen.length, 0);
      });

      it("turns a 429 into rate_limited with the server's wait, after the SDK's own retries", async () => {
        const rec = recorder(() =>
          json({ error: { message: "slow down" } }, 429, { "retry-after": "2" }),
        );
        mock.timers.enable({ apis: ["setTimeout"] });
        const ticker = setInterval(() => mock.timers.tick(5000), 2);
        try {
          await assert.rejects(make(rec.fn).embedTexts(["a"]), (e: unknown) => {
            const err = e as { code: string; details: { retryAfterMs: number } };
            assert.equal(err.code, "rate_limited");
            assert.equal(err.details.retryAfterMs, 2000);
            return true;
          });
        } finally {
          clearInterval(ticker);
          mock.timers.reset();
        }
        assert.ok(rec.seen.length > 1, "the SDK retried");
      });
    });
  }

  it("lets the gateway pick any zero-data-retention host, pinning none", async () => {
    const c = CASES[0]!;
    const rec = recorder((s) => json(c.respond(c.count(s.body), c.dim)));
    await hostedEmbedder({
      route: "gateway",
      vendor: "openai",
      model: "text-embedding-3-large",
      dimension: c.dim,
      key: { keyEnv: "TEST_KEY" },
      env: { TEST_KEY: KEY },
      fetch: rec.fn,
    }).embedTexts(["a"]);
    const s = rec.seen[0]!;
    assert.equal(s.headers["ai-embedding-model-specification-version"] !== undefined, true);
    assert.equal(s.headers["ai-model-id"], "openai/text-embedding-3-large");
    const opts = JSON.stringify(s.body) + JSON.stringify(s.headers);
    assert.ok(opts.includes('"zeroDataRetention":true'));
    assert.ok(opts.includes('"disallowPromptTraining":true'));
    assert.ok(!opts.includes('"only"') && !opts.includes('"order"'));
    assert.ok(!opts.includes("models"));
  });

  it('omits zeroDataRetention under retention "provider-terms" and keeps disallowPromptTraining', async () => {
    const c = CASES[0]!;
    const rec = recorder((s) => json(c.respond(c.count(s.body), c.dim)));
    await hostedEmbedder({
      route: "gateway",
      retention: "provider-terms",
      vendor: "openai",
      model: "text-embedding-3-large",
      dimension: c.dim,
      key: { keyEnv: "TEST_KEY" },
      env: { TEST_KEY: KEY },
      fetch: rec.fn,
    }).embedTexts(["a"]);
    const s = rec.seen[0]!;
    const opts = JSON.stringify(s.body) + JSON.stringify(s.headers);
    assert.ok(!opts.includes("zeroDataRetention"));
    assert.ok(opts.includes('"disallowPromptTraining":true'));
  });

  it("turns a rejected key into credential_missing naming the caller's variable", async () => {
    const rec = recorder(() =>
      json({ error: { message: "Invalid API key", type: "authentication_error" } }, 401),
    );
    const e = hostedEmbedder({
      route: "gateway",
      vendor: "openai",
      model: "text-embedding-3-large",
      key: { keyEnv: "MY_GATEWAY_KEY" },
      env: { MY_GATEWAY_KEY: KEY },
      fetch: rec.fn,
    });
    await assert.rejects(e.embedTexts(["a"]), (err: unknown) => {
      const x = err as { code: string; message: string; hint: string; details: object };
      assert.equal(x.code, "credential_missing");
      assert.equal(x.hint, "set MY_GATEWAY_KEY to a valid gateway API key");
      assert.deepEqual(x.details, {
        route: "gateway",
        vendor: "openai",
        model: "text-embedding-3-large",
        keyEnv: "MY_GATEWAY_KEY",
        status: 401,
      });
      assert.ok(!JSON.stringify(x).includes("AI_GATEWAY_API_KEY") && !x.message.includes(KEY));
      return true;
    });
  });

  it("asks openai and google for the configured dimension", async () => {
    const openai = recorder((s) => json(CASES[1]!.respond(CASES[1]!.count(s.body), 256)));
    await make2(CASES[1]!, openai.fn).embedTexts(["a"]);
    assert.equal(openai.seen[0]!.body.dimensions, 256);
    const google = recorder((s) => json(CASES[2]!.respond(CASES[2]!.count(s.body), 768)));
    await make2(CASES[2]!, google.fn).embedTexts(["a", "b"]);
    assert.equal(
      (google.seen[0]!.body.requests as { outputDimensionality: number }[])[0]
        ?.outputDimensionality,
      768,
    );
  });
});

function make2(c: Case, fetchFn: typeof fetch) {
  return hostedEmbedder({
    route: c.route,
    retention: c.route === "gateway" ? "zero" : "provider-terms",
    vendor: c.vendor,
    model: c.model,
    dimension: c.dim,
    key: { keyEnv: "TEST_KEY" },
    env: { TEST_KEY: KEY },
    fetch: fetchFn,
  });
}
