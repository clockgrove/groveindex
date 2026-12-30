import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openrouterProvider } from "../../src/hosted/catalog.ts";
import { type HostedOptions, type HostedUsage, hostedEmbedder } from "../../src/hosted/embedder.ts";

const SENTINEL = "sentinel-default-key-999";
const KEY = "sk-or-test";
const DEFAULT_VARS = ["OPENROUTER_API_KEY", "OPENROUTER_SERVER_URL", "OPENAI_API_KEY"];

interface Fixture {
  source: string;
  request: Record<string, unknown>;
  status: number;
  headers?: Record<string, string>;
  response: unknown;
}

const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`../fixtures/openrouter/${name}.json`, import.meta.url), "utf8"));

interface Seen {
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function replay(respond: (seen: Seen) => Response) {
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

const fromFixture = (f: Fixture) =>
  replay(
    () =>
      new Response(JSON.stringify(f.response), {
        status: f.status,
        headers: { "content-type": "application/json", ...f.headers },
      }),
  );

const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

const make = (fetchFn: typeof fetch, over: Partial<HostedOptions> = {}) =>
  hostedEmbedder({
    route: "openrouter",
    vendor: "openai",
    model: "text-embedding-3-large",
    dimension: 256,
    key: { keyEnv: "TEST_KEY" },
    env: { TEST_KEY: KEY },
    fetch: fetchFn,
    ...over,
  });

describe("hosted embedders through the OpenRouter route", () => {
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

  it("embeds a text batch with dataCollection, in index order, and records usage", async () => {
    const f = fixture("text-batch");
    const rec = fromFixture(f);
    const onUsage: HostedUsage[] = [];
    const e = make(rec.fn, { dataCollection: "deny", onUsage: (u) => onUsage.push(u) });
    assert.equal(e.id, "openrouter/openai/text-embedding-3-large");
    const out = await e.embedTexts(["alpha", "beta", "gamma"]);

    assert.equal(rec.seen.length, 1);
    const s = rec.seen[0] as Seen;
    assert.equal(s.url.href, "https://openrouter.ai/api/v1/embeddings");
    assert.equal(s.headers.authorization, `Bearer ${KEY}`);
    assert.ok(!JSON.stringify(s).includes(SENTINEL), "no default variable reaches the wire");
    assert.deepEqual(s.body, f.request);

    assert.equal(out.length, 3);
    out.forEach((v, i) => {
      assert.equal(v.length, 256);
      assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-5);
      assert.equal(v[i], 1, `vector ${i} is the one the service indexed ${i}`);
    });

    const expected = {
      route: "openrouter",
      vendor: "openai",
      model: "text-embedding-3-large",
      input: "text",
      count: 3,
      promptTokens: 3,
      cost: 0.00000006,
      isByok: false,
    };
    assert.deepEqual(e.usage, [expected]);
    assert.deepEqual(onUsage, [expected]);
    assert.equal(e.spent().usd, 0.00000006);
  });

  it("always sends zdr, and data_collection only when asked", async () => {
    const rec = fromFixture(fixture("text-batch"));
    await make(rec.fn).embedTexts(["alpha", "beta", "gamma"]);
    const provider = (rec.seen[0] as Seen).body.provider;
    assert.deepEqual(provider, { only: ["azure"], allow_fallbacks: false, zdr: true });
  });

  it("embeds images as image_url parts on a multimodal catalog model", async () => {
    const f = fixture("image-batch");
    const rec = fromFixture(f);
    const e = make(rec.fn, {
      vendor: "cohere",
      model: "embed-5-fast",
      dimension: 768,
      inputs: ["text", "image"],
    });
    assert.equal(e.id, "openrouter/cohere/embed-5-fast");
    assert.ok(e.embedImages);
    assert.equal(e.embedAudio, undefined);
    const out = await e.embedImages?.([png(1), png(2)]);
    assert.equal(out?.length, 2);
    assert.equal(out?.[1]?.length, 768);
    assert.equal(out?.[1]?.[1], 1);

    const s = rec.seen[0] as Seen;
    assert.deepEqual(s.body, f.request);
    assert.deepEqual((s.body.input as unknown[])[0], {
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${b64(png(1))}` } }],
    });
    assert.deepEqual(e.usage, [
      {
        route: "openrouter",
        vendor: "cohere",
        model: "embed-5-fast",
        input: "image",
        count: 2,
        promptTokens: 516,
        cost: 0,
        isByok: true,
      },
    ]);
  });

  it("sends audio and video as input_audio and input_video parts when the model takes them", async () => {
    const wav = Uint8Array.from(
      [..."RIFF", 0, 0, 0, 0, ..."WAVE"].map((c) => +(typeof c === "string" ? c.charCodeAt(0) : c)),
    );
    const mp4 = Uint8Array.from(
      [0, 0, 0, 24, ..."ftypisom"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c)),
    );
    const rec = replay((s) => {
      const n = (s.body.input as unknown[]).length;
      return new Response(
        JSON.stringify({
          id: "gen-emb-3",
          object: "list",
          model: "acme/omni-embed",
          data: Array.from({ length: n }, (_, i) => ({
            object: "embedding",
            index: i,
            embedding: [1, 1, 1, 1],
          })),
          usage: { prompt_tokens: n, total_tokens: n },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const e = make(rec.fn, {
      vendor: "acme",
      model: "omni-embed",
      dimension: 4,
      inputs: ["text", "audio", "video"],
      provider: "acme",
    });
    assert.equal(e.embedImages, undefined);
    await e.embedAudio?.([wav]);
    await e.embedVideo?.([mp4]);
    assert.deepEqual((rec.seen[0] as Seen).body.input, [
      { content: [{ type: "input_audio", input_audio: { data: b64(wav), format: "wav" } }] },
    ]);
    assert.deepEqual((rec.seen[1] as Seen).body.input, [
      { content: [{ type: "input_video", input_video: { data: b64(mp4), format: "mp4" } }] },
    ]);
    assert.equal((rec.seen[0] as Seen).body.dimensions, 4);
    assert.deepEqual(
      e.usage.map((u) => u.input),
      ["audio", "video"],
    );
  });

  it("derives each media format from the shared signature readers and refuses unknown bytes", async () => {
    const rec = replay((s) => {
      const n = (s.body.input as unknown[]).length;
      return new Response(
        JSON.stringify({
          object: "list",
          model: "acme/omni-embed",
          data: Array.from({ length: n }, (_, i) => ({
            object: "embedding",
            index: i,
            embedding: [1, 0, 0],
          })),
          usage: { prompt_tokens: n, total_tokens: n },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const e = make(rec.fn, {
      vendor: "acme",
      model: "omni-embed",
      dimension: 3,
      inputs: ["text", "audio", "video"],
      provider: "acme",
    });
    const bytes = (...xs: (string | number)[]) =>
      Uint8Array.from(
        xs.flatMap((x) => (typeof x === "string" ? [...x].map((c) => c.charCodeAt(0)) : [x])),
      );
    const aac = bytes(0xff, 0xf1, 0x50, 0x80);
    const mov = bytes(0, 0, 0, 20, "ftypqt  ");
    await e.embedAudio?.([aac]).catch(() => {});
    await e.embedVideo?.([mov]).catch(() => {});
    const fmt = (i: number, key: string) =>
      ((rec.seen[i] as Seen).body.input as { content: Record<string, { format: string }>[] }[])[0]
        ?.content[0]?.[key]?.format;
    assert.equal(fmt(0, "input_audio"), "aac");
    assert.equal(fmt(1, "input_video"), "mov");
    for (const call of [
      () => e.embedAudio?.([bytes("junk")]),
      () => e.embedVideo?.([bytes("junkjunkjunk")]),
    ]) {
      await assert.rejects(Promise.resolve().then(call), (err: unknown) => {
        assert.equal((err as { code: string }).code, "unsupported_media");
        return true;
      });
    }
    assert.equal(rec.seen.length, 2);
  });

  it("pins the listed provider for a model outside the catalog and needs provider for an unlisted one", async () => {
    const rec = fromFixture(fixture("text-batch"));
    for (const [vendor, model, slug] of [
      ["mongodb", "voyage-4-large", "voyageai"],
      ["mistralai", "codestral-embed-2505", "mistral"],
      ["qwen", "qwen3-embedding-8b", "deepinfra"],
    ] as const) {
      await make(rec.fn, { vendor, model, dimension: 256 }).embedTexts(["alpha", "beta", "gamma"]);
      assert.equal((rec.seen.at(-1) as Seen).body.model, `${vendor}/${model}`);
      assert.deepEqual((rec.seen.at(-1) as Seen).body.provider, {
        only: [slug],
        allow_fallbacks: false,
        zdr: true,
      });
    }
    assert.throws(
      () => make(rec.fn, { vendor: "acme", model: "unlisted-embed", dimension: 4 }),
      (e: unknown) => (e as { code: string }).code === "invalid_input",
    );
    assert.equal(rec.seen.length, 3);
  });

  it("lists in docs/openrouter.md the provider the route pins for every model", () => {
    const doc = readFileSync(new URL("../../docs/openrouter.md", import.meta.url), "utf8");
    const rows = doc.split("\n").filter((l) => l.startsWith("| `"));
    assert.ok(rows.length > 0);
    for (const row of rows) {
      const cells = row.split("|").map((c) => c.trim().replaceAll("`", ""));
      const id = cells[1] as string;
      const slash = id.indexOf("/");
      assert.equal(openrouterProvider(id.slice(0, slash), id.slice(slash + 1)), cells[4], id);
    }
  });

  it("sends Gemini Embedding 2 one input per request, pinned to google-vertex with zdr", async () => {
    const rec = replay(
      () =>
        new Response(
          JSON.stringify({
            id: "gen-emb-g",
            object: "list",
            model: "google/gemini-embedding-2",
            data: [{ object: "embedding", index: 0, embedding: [1, ...new Array(767).fill(0)] }],
            usage: { prompt_tokens: 1, total_tokens: 1 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const e = make(rec.fn, { vendor: "google", model: "gemini-embedding-2", dimension: 768 });
    const out = await e.embedTexts(["alpha", "beta", "gamma"]);
    assert.equal(out.length, 3);
    assert.deepEqual(
      rec.seen.map((s) => s.body.input),
      [["alpha"], ["beta"], ["gamma"]],
    );
    for (const s of rec.seen) {
      assert.deepEqual(s.body.provider, {
        only: ["google-vertex"],
        allow_fallbacks: false,
        zdr: true,
      });
    }
  });

  it('with retention "provider-terms" omits zdr and batches Gemini Embedding 2 on google-ai-studio', async () => {
    const rec = replay((s) => {
      const n = (s.body.input as unknown[]).length;
      return new Response(
        JSON.stringify({
          id: "gen-emb-g",
          object: "list",
          model: "google/gemini-embedding-2",
          data: Array.from({ length: n }, (_, index) => ({
            object: "embedding",
            index,
            embedding: [1, ...new Array(767).fill(0)],
          })),
          usage: { prompt_tokens: n, total_tokens: n },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const e = make(rec.fn, {
      vendor: "google",
      model: "gemini-embedding-2",
      dimension: 768,
      retention: "provider-terms",
    });
    assert.equal(e.hosted.retention, "provider-terms");
    const out = await e.embedTexts(["alpha", "beta", "gamma"]);
    assert.equal(out.length, 3);
    assert.equal(rec.seen.length, 1);
    assert.deepEqual(rec.seen[0]?.body.input, ["alpha", "beta", "gamma"]);
    assert.deepEqual(rec.seen[0]?.body.provider, {
      only: ["google-ai-studio"],
      allow_fallbacks: false,
    });
  });

  it('with retention "provider-terms" keeps the listed pin for a model with no retaining host and omits zdr', async () => {
    const rec = fromFixture(fixture("text-batch"));
    await make(rec.fn, { vendor: "cohere", model: "embed-5-pro", retention: "provider-terms" })
      .embedTexts(["a"])
      .catch(() => undefined);
    assert.deepEqual(rec.seen[0]?.body.provider, { only: ["cohere"], allow_fallbacks: false });
  });

  it("asks OpenAI itself for its models only under provider terms, within its tokens per request", async () => {
    const rec = replay((s) =>
      Response.json({
        id: "gen-emb-o",
        object: "list",
        model: "openai/text-embedding-3-small",
        data: (s.body.input as string[]).map((_, index) => ({
          object: "embedding",
          index,
          embedding: [1, ...new Array(511).fill(0)],
        })),
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }),
    );
    const small = { model: "text-embedding-3-small", dimension: 512 };
    // 700 passages of 1000 bytes: more than 300,000 tokens is refused, and a token is at least a byte.
    const texts = new Array(700).fill("x".repeat(1000));
    const e = make(rec.fn, { ...small, retention: "provider-terms" });
    assert.equal((await e.embedTexts(texts)).length, 700);
    assert.deepEqual(
      rec.seen.map((s) => (s.body.input as string[]).length),
      [300, 300, 100],
    );
    assert.deepEqual(rec.seen[0]?.body.provider, { only: ["openai"], allow_fallbacks: false });
  });

  it('defaults retention to "zero" and sends zdr', async () => {
    const rec = fromFixture(fixture("text-batch"));
    const e = make(rec.fn);
    assert.equal(e.hosted.retention, "zero");
    await e.embedTexts(["a"]).catch(() => undefined);
    assert.equal((rec.seen[0]?.body.provider as { zdr?: boolean } | undefined)?.zdr, true);
  });

  it("lets an error onUsage throws reach the caller as thrown", async () => {
    const rec = fromFixture(fixture("text-batch"));
    const boom = new Error("ledger full");
    const e = make(rec.fn, {
      onUsage: () => {
        throw boom;
      },
    });
    await assert.rejects(e.embedTexts(["alpha", "beta", "gamma"]), (err: unknown) => err === boom);
    assert.equal(e.usage.length, 1);
    assert.equal(rec.seen.length, 1);
  });

  it("pins the catalog's provider and sends no dimensions for a fixed-size model", async () => {
    const rec = replay(
      () =>
        new Response(
          JSON.stringify({
            id: "gen-emb-4",
            object: "list",
            model: "any",
            data: [{ object: "embedding", index: 0, embedding: [1, ...new Array(1023).fill(0)] }],
            usage: { prompt_tokens: 1, total_tokens: 1 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const fixed = make(rec.fn, {
      vendor: "mongodb",
      model: "voyage-multimodal-3.5",
      dimension: 1024,
    });
    await fixed.embedTexts(["a"]);
    const s = rec.seen[0] as Seen;
    assert.equal("dimensions" in s.body, false);
    assert.deepEqual(s.body.provider, { only: ["voyageai"], allow_fallbacks: false, zdr: true });

    const cohere = make(rec.fn, { vendor: "cohere", model: "embed-5-fast", dimension: 1024 });
    await cohere.embedTexts(["a"]);
    assert.deepEqual((rec.seen[1] as Seen).body.provider, {
      only: ["cohere"],
      allow_fallbacks: false,
      zdr: true,
    });
    assert.equal((rec.seen[1] as Seen).body.dimensions, 1024);
  });

  it("lets the provider option override the catalog's", async () => {
    const rec = fromFixture(fixture("text-batch"));
    await make(rec.fn, { provider: "azure" }).embedTexts(["alpha", "beta", "gamma"]);
    assert.deepEqual((rec.seen[0] as Seen).body.provider, {
      only: ["azure"],
      allow_fallbacks: false,
      zdr: true,
    });
  });

  it("turns a refused request into remote_failed with no key and no usage", async () => {
    const f = fixture("refused");
    const rec = fromFixture(f);
    const e = make(rec.fn, { dataCollection: "deny" });
    await assert.rejects(e.embedTexts(["alpha"]), (err: unknown) => {
      const x = err as { code: string; message: string; details?: unknown };
      assert.equal(x.code, "remote_failed");
      assert.equal((x.details as { status: number }).status, f.status);
      assert.ok(x.message.includes("No endpoints found matching your data policy"));
      assert.ok(!`${x.message}${JSON.stringify(x.details)}`.includes(KEY));
      return true;
    });
    assert.deepEqual((rec.seen[0] as Seen).body, f.request);
    assert.equal(e.usage.length, 0);
  });

  it("turns a 429 into rate_limited with the server's wait", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ticker = setInterval(() => t.mock.timers.tick(5000), 2);
    t.after(() => clearInterval(ticker));
    const rec = replay(
      () =>
        new Response(JSON.stringify({ error: { code: 429, message: "slow down" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "2" },
        }),
    );
    const e = make(rec.fn);
    await assert.rejects(e.embedTexts(["a"]), (err: unknown) => {
      const x = err as { code: string; details: { retryAfterMs: number } };
      assert.equal(x.code, "rate_limited");
      assert.equal(x.details.retryAfterMs, 2000);
      return true;
    });
    assert.equal(rec.seen.length, 3);
    assert.equal(e.usage.length, 0);
  });

  it("rejects dataCollection and provider off the openrouter route before any request", () => {
    const rec = replay(() => new Response("{}"));
    const bad = (over: Partial<HostedOptions>) =>
      assert.throws(
        () => make(rec.fn, { route: "openai", ...over }),
        (e: unknown) => (e as { code: string }).code === "invalid_input",
      );
    bad({ provider: "azure" });
    assert.throws(
      () => make(rec.fn, { provider: "" }),
      (e: unknown) => (e as { code: string }).code === "invalid_input",
    );
    bad({ dataCollection: "deny" });
    assert.throws(
      () => make(rec.fn, { dataCollection: "allow" as "deny" }),
      (e: unknown) => (e as { code: string }).code === "invalid_input",
    );
    assert.equal(rec.seen.length, 0);
  });
});
