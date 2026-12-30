// biome-ignore-all lint/suspicious/noExplicitAny: request bodies and fixtures are free-form JSON
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { mistralRoute } from "../../src/hosted/routes/mistral.ts";

const KEY = "secret-abc";
const SENTINEL = "sentinel-must-not-be-sent";
const env = { TEST_KEY: KEY, MISTRAL_API_KEY: SENTINEL };
// The SDK reads process.env, not the env option: its default variable holds a sentinel here.
let savedKey: string | undefined;
before(() => {
  savedKey = process.env.MISTRAL_API_KEY;
  process.env.MISTRAL_API_KEY = SENTINEL;
});
after(() => {
  if (savedKey === undefined) delete process.env.MISTRAL_API_KEY;
  else process.env.MISTRAL_API_KEY = savedKey;
});
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/hosted/mistral.json", import.meta.url), "utf8"),
);

interface Seen {
  url: string;
  headers: Headers;
  body: any;
}
function recorder(respond: (seen: Seen, n: number) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    const s = {
      url: String(url),
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    seen.push(s);
    return respond(s, seen.length);
  }) as typeof fetch;
  return { seen, fetchFn };
}
const json = (v: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(v), { headers: { "content-type": "application/json" }, ...init });
const vec = (i: number) => [3 + i, 4, ...Array(1022).fill(0)];
const reply =
  (c: any, reversed = false) =>
  (s: Seen) => {
    const data = (s.body.input as unknown[]).map((_, index) => ({
      object: "embedding",
      embedding: vec(index),
      index,
    }));
    return json({ ...c.response, data: reversed ? data.reverse() : data });
  };
const options = (c: any, fetchFn: typeof fetch) => ({
  route: "mistral" as const,
  retention: "provider-terms" as const,
  vendor: c.vendor,
  model: c.model,
  dimension: c.dimension,
  key: { keyEnv: "TEST_KEY" },
  env,
  fetch: fetchFn,
});
const run = (e: ReturnType<typeof hostedEmbedder>, c: any) =>
  c.kind === "text"
    ? e.embedTexts(c.items)
    : (e.embedImages as NonNullable<typeof e.embedImages>)(c.items.map(() => PNG));

describe("mistral route against the vendor reference fixture", () => {
  it("cites the vendor's API reference", () => {
    assert.ok(fixture.source.includes("docs.mistral.ai"));
  });

  for (const c of fixture.cases) {
    for (const reversed of [false, true]) {
      it(`${c.name}${reversed ? " (reply in reversed index order)" : ""}`, async () => {
        const { seen, fetchFn } = recorder(reply(c, reversed));
        const e = hostedEmbedder(options(c, fetchFn));
        const out = await run(e, c);
        assert.equal(seen.length, 1);
        assert.equal(new URL(seen[0]!.url).pathname, c.request.path);
        assert.equal(new URL(seen[0]!.url).host, "api.mistral.ai");
        assert.deepEqual(seen[0]!.body, c.request.body);
        assert.equal(seen[0]!.headers.get("authorization"), `Bearer ${KEY}`);
        assert.ok(!JSON.stringify([...seen[0]!.headers]).includes(SENTINEL));
        assert.equal(out.length, c.items.length);
        for (const v of out) assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-5);
        // Input i gets [3 + i, 4, 0...]: after normalising, the first component rises with i.
        if (out.length > 1) assert.ok(out[0]![0]! < out[1]![0]!);
        assert.deepEqual(e.spent?.().billedUnits, {
          promptTokens: c.response.usage.prompt_tokens,
          totalTokens: c.response.usage.total_tokens,
        });
      });
    }
  }
});

describe("mistral route", () => {
  const text = fixture.cases[0];
  it("offers images and never video or audio", () => {
    const { fetchFn } = recorder(reply(text));
    const m = hostedEmbedder(options(fixture.cases[1], fetchFn));
    assert.ok(m.embedImages);
    assert.equal((m as any).embedVideo, undefined);
    assert.equal((m as any).embedAudio, undefined);
  });

  it("refuses video with a typed error before any request", async () => {
    const mm = fixture.cases[1];
    const { seen, fetchFn } = recorder(reply(mm));
    assert.throws(
      () => hostedEmbedder({ ...options(mm, fetchFn), inputs: ["text", "image", "video"] }),
      (e: unknown) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    const client = mistralRoute(async () => {})({
      key: KEY,
      retention: "provider-terms" as const,
      vendor: mm.vendor,
      model: mm.model,
      dimension: mm.dimension,
      baseUrl: "https://api.mistral.ai/v1",
      fetch: fetchFn,
      inputs: ["text", "image", "video"],
    });
    await assert.rejects(
      client.embed("video", [new Uint8Array([0, 0, 0, 24])]),
      (e: unknown) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    assert.equal(seen.length, 0);
  });

  it("keeps a configured base path as given and appends only /embeddings", async () => {
    for (const [baseUrl, url] of [
      ["https://api.mistral.ai/v1", "https://api.mistral.ai/v1/embeddings"],
      ["https://proxy.example/mistral", "https://proxy.example/mistral/embeddings"],
      ["https://proxy.example/mistral/v1/", "https://proxy.example/mistral/v1/embeddings"],
    ] as const) {
      const { seen, fetchFn } = recorder(reply(text));
      const client = mistralRoute(async () => {})({
        key: KEY,
        retention: "provider-terms" as const,
        vendor: text.vendor,
        model: text.model,
        dimension: text.dimension,
        baseUrl,
        fetch: fetchFn,
      });
      await client.embed("text", ["a"]);
      assert.deepEqual(
        seen.map((s) => s.url),
        [url],
      );
    }
  });

  it("splits batches at 32", async () => {
    const { seen, fetchFn } = recorder(reply(text));
    const e = hostedEmbedder(options(text, fetchFn));
    await e.embedTexts(Array.from({ length: 33 }, (_, i) => `t${i}`));
    assert.deepEqual(
      seen.map((s) => s.body.input.length),
      [32, 1],
    );
  });

  it("retries a 429 honouring retry-after, then succeeds", async () => {
    const { seen, fetchFn } = recorder((s, n) =>
      n === 1
        ? json({ message: "slow" }, { status: 429, headers: { "retry-after": "2" } })
        : reply(text)(s),
    );
    const waits: number[] = [];
    const e = hostedEmbedder(options(text, fetchFn), {
      factory: mistralRoute(async (ms) => {
        waits.push(ms);
      }),
    });
    assert.equal((await e.embedTexts(["a"])).length, 1);
    assert.equal(seen.length, 2);
    assert.deepEqual(waits, [2000]);
  });

  it("raises rate_limited after three requests on a persistent 429", async () => {
    const waits: number[] = [];
    const { seen, fetchFn } = recorder(() =>
      json({ message: "slow" }, { status: 429, headers: { "retry-after": "120" } }),
    );
    const e = hostedEmbedder(options(text, fetchFn), {
      factory: mistralRoute(async (ms) => {
        waits.push(ms);
      }),
    });
    const err = await e.embedTexts(["a"]).catch((x) => x);
    assert.ok(err instanceof GroveIndexError);
    assert.equal(err.code, "rate_limited");
    assert.equal(err.details?.retryAfterMs, 120_000);
    assert.equal(seen.length, 3);
    assert.deepEqual(waits, [30_000, 30_000]);
    assert.ok(!String(err.message + JSON.stringify(err.details)).includes(KEY));
  });
});
