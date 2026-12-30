// biome-ignore-all lint/suspicious/noExplicitAny: request and response bodies are free-form JSON
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteName } from "../../src/hosted/route.ts";

const SENTINEL = "sentinel-default-key-999";
const DEFAULT_VARS = [
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "VERCEL_OIDC_TOKEN",
  "COHERE_API_KEY",
  "CO_API_KEY",
  "VOYAGE_API_KEY",
];
const KEY = "sk-secret-123";

const MEDIA: Record<string, Uint8Array> = {
  png: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
  wav: Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]),
  mp4: Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
};

type Kind = "text" | "image" | "audio" | "video";
interface FixtureCase {
  name: string;
  route: RouteName;
  vendor: string;
  model: string;
  dimension: number;
  kind: Kind;
  items: (string | { media: string })[];
  request: { path: string; body: Record<string, any> };
  response: Record<string, any>;
}
interface Fixture {
  source: string;
  cases: FixtureCase[];
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`../fixtures/hosted/${name}.json`, import.meta.url), "utf8"));

const vec = (dim: number, seed: number) =>
  Array.from({ length: dim }, (_, i) => ((i + seed) % 7) + 1);

/** The vendor's response for one request: the fixture's fields plus one vector per input. */
function reply(route: RouteName, body: any, dim: number, extra: Record<string, any>) {
  const vectors = (n: number) => Array.from({ length: n }, (_, i) => vec(dim, i));
  switch (route) {
    case "gateway":
      return { embeddings: vectors(body.values.length), ...extra };
    case "openai":
      return {
        data: vectors(body.input.length).map((embedding, index) => ({
          object: "embedding",
          index,
          embedding,
        })),
        ...extra,
      };
    case "google":
      return body.requests
        ? { embeddings: vectors(body.requests.length).map((values) => ({ values })) }
        : { embedding: { values: vec(dim, 0) } };
    case "cohere":
      return {
        embeddings: { float: vectors((body.texts ?? body.inputs).length) },
        meta: { billed_units: {} },
        ...extra,
      };
    default:
      return {
        object: "list",
        data: vectors((body.input ?? body.inputs).length).map((embedding, index) => ({
          object: "embedding",
          index,
          embedding,
        })),
        ...extra,
      };
  }
}

interface Seen {
  url: URL;
  headers: Headers;
  body: any;
}
function recorder(respond: (seen: Seen, n: number) => Response) {
  const seen: Seen[] = [];
  const fn: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const entry = {
      url: new URL(req.url),
      headers: req.headers,
      body: JSON.parse(await req.text()),
    };
    seen.push(entry);
    return respond(entry, seen.length);
  };
  return { seen, fn };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function embedderFor(
  c: Pick<FixtureCase, "route" | "vendor" | "model" | "dimension">,
  fn: typeof fetch,
) {
  return hostedEmbedder({
    route: c.route,
    retention: c.route === "gateway" ? "zero" : "provider-terms",
    vendor: c.vendor,
    model: c.model,
    dimension: c.dimension,
    key: { keyEnv: "TEST_KEY" },
    env: { TEST_KEY: KEY },
    fetch: fn,
  });
}

function run(c: FixtureCase, fn: typeof fetch) {
  const e: any = embedderFor(c, fn);
  const items = c.items.map((i) => (typeof i === "string" ? i : MEDIA[i.media]));
  switch (c.kind) {
    case "text":
      return e.embedTexts(items);
    case "image":
      return e.embedImages(items);
    case "audio":
      return e.embedAudio(items);
    case "video":
      return e.embedVideo(items);
  }
}

async function withTickedBackoff<T>(go: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["setTimeout"] });
  const ticker = setInterval(() => mock.timers.tick(5000), 2);
  try {
    return await go();
  } finally {
    clearInterval(ticker);
    mock.timers.reset();
  }
}

const ROUTES = ["gateway", "openai", "google", "cohere", "voyage"] as const;
const LIMITS: Record<
  (typeof ROUTES)[number],
  { vendor: string; model: string; dimension: number; limit: number }
> = {
  gateway: { vendor: "google", model: "gemini-embedding-2", dimension: 768, limit: 100 },
  openai: { vendor: "openai", model: "text-embedding-3-large", dimension: 256, limit: 2048 },
  google: { vendor: "google", model: "gemini-embedding-2", dimension: 768, limit: 100 },
  cohere: { vendor: "cohere", model: "embed-v5.0-pro", dimension: 512, limit: 96 },
  voyage: { vendor: "voyage", model: "voyage-4", dimension: 256, limit: 128 },
};
const countIn = (b: any): number =>
  (b.values ?? b.input ?? b.texts ?? b.inputs ?? b.requests ?? [0]).length;

describe("hosted embedders through the AI SDK: requests match the vendors' reference", () => {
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

  for (const route of ROUTES) {
    const fx = fixture(route);
    describe(route, () => {
      it("cites the vendor's API reference", () => {
        assert.match(fx.source, /^https:\/\//);
      });

      for (const c of fx.cases) {
        it(`${c.name}: parts, dimensions and key match the fixture`, async () => {
          const rec = recorder((s) => json(reply(c.route, s.body, c.dimension, c.response)));
          const out = await run(c, rec.fn);
          assert.equal(out.length, c.items.length);
          assert.equal(rec.seen.length, 1);
          const s = rec.seen[0] as Seen;
          assert.equal(s.url.pathname, c.request.path);
          assert.deepEqual(s.body, c.request.body);
          const wire = `${s.url.href}\n${[...s.headers].flat().join("\n")}`;
          assert.ok(wire.includes(KEY), "the keyEnv value is on the wire");
          assert.ok(!wire.includes(SENTINEL), "no default key variable is read");
        });
      }

      it("splits a batch at the route's limit", async () => {
        const { vendor, model, dimension, limit } = LIMITS[route];
        const rec = recorder((s) => json(reply(route, s.body, dimension, {})));
        const texts = Array.from({ length: limit + 1 }, (_, i) => `t${i}`);
        const out = await embedderFor({ route, vendor, model, dimension }, rec.fn).embedTexts(
          texts,
        );
        assert.equal(out.length, limit + 1);
        assert.deepEqual(
          rec.seen.map((s) => countIn(s.body)),
          [limit, 1],
        );
      });

      it("retries a 429 with retry-after and completes the batch", async () => {
        const { vendor, model, dimension } = LIMITS[route];
        const rec = recorder((s, n) =>
          n === 1
            ? json({ error: { message: "slow down" }, message: "slow down" }, 429, {
                "retry-after": "0",
              })
            : json(reply(route, s.body, dimension, {})),
        );
        const out = await withTickedBackoff(() =>
          embedderFor({ route, vendor, model, dimension }, rec.fn).embedTexts(["a", "b"]),
        );
        assert.equal(rec.seen.length, 2);
        assert.equal(out.length, 2);
      });
    });
  }

  it("records the gateway's reported cost", async () => {
    const c = fixture("gateway").cases[0] as FixtureCase;
    const rec = recorder((s) => json(reply(c.route, s.body, c.dimension, c.response)));
    const e = embedderFor(c, rec.fn);
    await e.embedTexts(["a", "b"]);
    assert.equal(e.spent().usd, 0.000012);
  });

  it("leaves the gateway's cost unknown when the response reports none", async () => {
    const c = fixture("gateway").cases[1] as FixtureCase;
    const rec = recorder((s) => json(reply(c.route, s.body, c.dimension, c.response)));
    const e = embedderFor(c, rec.fn);
    await e.embedTexts(["a", "b"]);
    assert.equal(e.spent().usd, "unknown");
  });

  it("leaves the gateway's cost unknown when the response reports an empty one", async () => {
    const c = fixture("gateway").cases[0] as FixtureCase;
    for (const cost of [null, "", [], "  "]) {
      const response = {
        ...c.response,
        providerMetadata: { gateway: { ...c.response.providerMetadata?.gateway, cost } },
      };
      const rec = recorder((s) => json(reply(c.route, s.body, c.dimension, response)));
      const e = embedderFor(c, rec.fn);
      await e.embedTexts(["a", "b"]);
      assert.equal(e.spent().usd, "unknown", `cost ${JSON.stringify(cost)}`);
    }
  });

  it("records Cohere's billed units, text and image", async () => {
    const [text, image] = fixture("cohere").cases as [FixtureCase, FixtureCase];
    const rec = recorder((s) => {
      const c = s.body.inputs ? image : text;
      return json(reply(c.route, s.body, text.dimension, c.response));
    });
    const e = embedderFor(text, rec.fn) as any;
    await e.embedTexts(["a", "b"]);
    await e.embedImages([MEDIA.png]);
    assert.deepEqual(e.spent().billedUnits, { inputTokens: 7, imageTokens: 256 });
  });

  it("refuses bytes it cannot name a MIME type for before any request", async () => {
    const rec = recorder(() => json({}));
    const e: any = embedderFor(
      { route: "google", vendor: "google", model: "gemini-embedding-2", dimension: 768 },
      rec.fn,
    );
    await assert.rejects(
      e.embedAudio([Uint8Array.from([1, 2, 3, 4])]),
      (err: any) => err.code === "unsupported_media",
    );
    assert.equal(rec.seen.length, 0);
  });
});
