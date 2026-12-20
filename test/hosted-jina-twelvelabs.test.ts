// biome-ignore-all lint/suspicious/noExplicitAny: request bodies and fixtures are free-form JSON
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import { jinaRoute } from "../src/hosted/routes/jina.ts";

const KEY = "secret-abc";
const SENTINEL = "sentinel-must-not-be-sent";
const env = {
  TEST_KEY: KEY,
  JINA_API_KEY: SENTINEL,
  TWELVE_LABS_API_KEY: SENTINEL,
  TWELVELABS_API_KEY: SENTINEL,
};

interface Seen {
  url: string;
  headers: Headers;
  body: unknown;
}
function recorder(respond: (seen: Seen, n: number) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    const s = { url: String(url), headers: new Headers(init?.headers), body: init?.body };
    seen.push(s);
    return respond(s, seen.length);
  }) as typeof fetch;
  return { seen, fetchFn };
}
const json = (v: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(v), { headers: { "content-type": "application/json" }, ...init });
const norm = (v: Float32Array) => Math.hypot(...v);

describe("jina route", () => {
  const jinaOpts = (fetchFn: typeof fetch, extra = {}) => ({
    route: "jina" as const,
    vendor: "jina",
    model: "jina-clip-v2",
    key: { keyEnv: "TEST_KEY" },
    env,
    fetch: fetchFn,
    ...extra,
  });
  const reply = (s: Seen) => {
    const input = (JSON.parse(s.body as string) as { input: unknown[] }).input;
    return json({
      data: input
        .map((_, i) => ({ index: i, embedding: [3 + i, 4, ...Array(1022).fill(0)] }))
        .reverse(),
      usage: { total_tokens: 5 },
    });
  };

  it("sends text and images with only the keyEnv key, orders by index, normalises", async () => {
    const { seen, fetchFn } = recorder(reply);
    const e = hostedEmbedder(jinaOpts(fetchFn));
    const t = await e.embedTexts(["a", "b"]);
    assert.equal(seen[0]!.url, "https://api.jina.ai/v1/embeddings");
    assert.equal(seen[0]!.headers.get("authorization"), `Bearer ${KEY}`);
    const body = JSON.parse(seen[0]!.body as string);
    assert.equal(body.model, "jina-clip-v2");
    assert.deepEqual(body.input, [{ text: "a" }, { text: "b" }]);
    assert.ok(Math.abs(norm(t[0]!) - 1) < 1e-6);
    assert.ok(t[0]![0]! < t[1]![0]!);
    assert.ok(e.embedImages);
    await e.embedImages([new Uint8Array([1, 2, 3])]);
    assert.deepEqual(JSON.parse(seen[1]!.body as string).input, [{ image: "AQID" }]);
    for (const s of seen) assert.ok(!JSON.stringify([...s.headers]).includes(SENTINEL));
    assert.equal(e.embedAudio, undefined);
  });

  it("splits batches at the catalog limit", async () => {
    const { seen, fetchFn } = recorder(reply);
    const e = hostedEmbedder(jinaOpts(fetchFn));
    const texts = Array.from({ length: 2049 }, (_, i) => `t${i}`);
    const out = await e.embedTexts(texts).catch((x) => x);
    assert.ok(Array.isArray(out));
    assert.deepEqual(
      seen.map((s) => (JSON.parse(s.body as string).input as unknown[]).length),
      [2048, 1],
    );
  });

  it("retries a 429 twice honouring Retry-After, then raises rate_limited", async () => {
    const waits: number[] = [];
    const { seen, fetchFn } = recorder(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
    );
    const e = hostedEmbedder(jinaOpts(fetchFn), {
      factory: jinaRoute(async (ms) => {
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

  it("succeeds when a retry gets through", async () => {
    const { seen, fetchFn } = recorder((s, n) =>
      n === 1 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : reply(s),
    );
    const waits: number[] = [];
    const e = hostedEmbedder(jinaOpts(fetchFn), {
      factory: jinaRoute(async (ms) => {
        waits.push(ms);
      }),
    });
    assert.equal((await e.embedTexts(["a"])).length, 1);
    assert.equal(seen.length, 2);
    assert.deepEqual(waits, [2000]);
  });
});

describe("jina route against the vendor reference fixture", () => {
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/hosted/jina.json", import.meta.url), "utf8"),
  );
  const options = (c: any, fetchFn: typeof fetch) => ({
    route: "jina" as const,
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

  it("cites the vendor's OpenAPI", () => {
    assert.ok(fixture.source.includes("https://api.jina.ai/openapi.json"));
  });

  for (const c of fixture.cases as any[]) {
    it(`replays ${c.name}`, async () => {
      const { seen, fetchFn } = recorder((s) => {
        const n = (JSON.parse(s.body as string) as { input: unknown[] }).input.length;
        const data = Array.from({ length: n }, (_, index) => ({
          object: "embedding",
          index,
          embedding: Array.from({ length: c.dimension }, (_, i) => ((i + index) % 7) + 1),
        })).reverse();
        return json({ ...c.response, data });
      });
      const e = hostedEmbedder(options(c, fetchFn));
      const out = await run(e, c);
      assert.equal(seen.length, 1);
      assert.equal(new URL(seen[0]!.url).pathname, c.request.path);
      assert.deepEqual(JSON.parse(seen[0]!.body as string), c.request.body);
      assert.equal(seen[0]!.headers.get("authorization"), `Bearer ${KEY}`);
      assert.equal(out.length, c.items.length);
      for (const v of out) {
        assert.equal(v.length, c.dimension);
        assert.ok(Math.abs(norm(v) - 1) < 1e-5);
      }
      assert.ok(out[0]![0]! !== out[out.length - 1]![0]! || out.length === 1);
      const u = c.response.usage;
      const expected: Record<string, number> = { totalTokens: u.total_tokens };
      if (typeof u.prompt_tokens === "number") expected.promptTokens = u.prompt_tokens;
      if (typeof u.image_tokens === "number") expected.imageTokens = u.image_tokens;
      assert.deepEqual(e.spent().billedUnits, expected);
    });
  }

  it("refuses a dimension outside the catalog before any request", () => {
    for (const [model, dimension] of [
      ["jina-embeddings-v4", 100],
      ["jina-clip-v2", 2048],
    ] as const) {
      const { seen, fetchFn } = recorder(() => json({}));
      const make = () =>
        hostedEmbedder({ ...options({ vendor: "jina", model, dimension }, fetchFn) });
      assert.throws(make, (err: unknown) => {
        assert.ok(err instanceof GroveIndexError);
        assert.equal(err.code, "invalid_input");
        return true;
      });
      assert.equal(seen.length, 0);
    }
  });

  it("fails on a base64 string where a vector is expected", async () => {
    const { fetchFn } = recorder(() =>
      json({ data: [{ index: 0, embedding: "AAAA" }], usage: { total_tokens: 1 } }),
    );
    const c = { vendor: "jina", model: "jina-clip-v2", dimension: 64 };
    const e = hostedEmbedder(options(c, fetchFn));
    const err = await e.embedTexts(["a"]).catch((x) => x);
    assert.ok(err instanceof GroveIndexError);
    assert.equal(err.code, "invalid_input");
  });
});

describe("twelvelabs route", () => {
  const model = "marengo3.0";
  const opts = {
    route: "twelvelabs" as const,
    vendor: "twelvelabs",
    model,
    key: { keyEnv: "TEST_KEY" },
    env,
  };
  const vec = (n: number, v: number) => Array.from({ length: n }, () => v);
  const original = globalThis.fetch;
  let rec: ReturnType<typeof recorder>;
  const stub = (respond: (seen: Seen, n: number) => Response) => {
    rec = recorder(respond);
    globalThis.fetch = rec.fetchFn;
    return rec.seen;
  };
  // The SDK reads process.env, not the env option: its default variables hold a sentinel here.
  const SDK_VARS = ["TWELVE_LABS_API_KEY", "TWELVELABS_API_KEY", "TWELVELABS_BASE_URL"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const v of SDK_VARS) {
      saved[v] = process.env[v];
      process.env[v] = SENTINEL;
    }
  });
  afterEach(() => {
    globalThis.fetch = original;
    for (const v of SDK_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });
  const bodyOf = (s: Seen) => JSON.parse(s.body as string);
  const shapes = (s: Seen) => {
    const b = bodyOf(s);
    const many = b.input_type === "audio" || b.input_type === "video";
    return json({
      data: many
        ? [{ embedding: vec(512, 1) }, { embedding: vec(512, 3) }]
        : [{ embedding: vec(512, 2) }],
    });
  };

  it("embeds each modality with x-api-key from keyEnv, ignoring an injected fetch", async () => {
    const seen = stub(shapes);
    const injected = (async () => {
      throw new Error("injected fetch must not be used");
    }) as typeof fetch;
    const e = hostedEmbedder({ ...opts, fetch: injected });
    assert.deepEqual(e.inputs, ["text", "image", "audio", "video"]);
    assert.ok(e.embedVideo && e.embedAudio && e.embedImages);

    const t = (await e.embedTexts(["hello"]))[0]!;
    const i = (await e.embedImages([new Uint8Array([1])]))[0]!;
    const a = (await e.embedAudio([new Uint8Array([2])]))[0]!;
    const v = (await e.embedVideo([new Uint8Array([3, 3])]))[0]!;
    for (const x of [t, i, a, v]) assert.ok(Math.abs(norm(x) - 1) < 1e-5);

    assert.equal(seen.length, 4);
    for (const s of seen) {
      assert.equal(s.url, "https://api.twelvelabs.io/v1.3/embed-v2");
      assert.equal(s.headers.get("x-api-key"), KEY);
      assert.ok(!JSON.stringify([...s.headers]).includes(SENTINEL));
      assert.equal(bodyOf(s).model_name, model);
    }
    assert.equal(bodyOf(seen[0]!).text.input_text, "hello");
    assert.equal(bodyOf(seen[1]!).image.media_source.base64_string, "AQ==");
    assert.equal(bodyOf(seen[2]!).audio.media_source.base64_string, "Ag==");
    assert.equal(bodyOf(seen[3]!).video.media_source.base64_string, "AwM=");
  });

  it("averages segment vectors of a clip", async () => {
    stub(() =>
      json({
        data: [{ embedding: [1, 0, ...vec(510, 0)] }, { embedding: [0, 1, ...vec(510, 0)] }],
      }),
    );
    const e = hostedEmbedder({ ...opts, fetch: original });
    assert.ok(e.embedVideo);
    const v = (await e.embedVideo([new Uint8Array([1])]))[0]!;
    assert.ok(Math.abs(v[0]! - v[1]!) < 1e-6 && v[0]! > 0.7);
  });

  it("sends one input per request", async () => {
    const seen = stub(shapes);
    const e = hostedEmbedder({ ...opts, fetch: original });
    await e.embedTexts(["a", "b", "c"]);
    assert.equal(seen.length, 3);
  });

  it("maps a 429 after the SDK's retries to rate_limited with Retry-After", async () => {
    const seen = stub(() => new Response("slow", { status: 429, headers: { "retry-after": "7" } }));
    mock.timers.enable({ apis: ["setTimeout"] });
    const ticker = setInterval(() => mock.timers.tick(5000), 2);
    try {
      const e = hostedEmbedder({ ...opts, fetch: original });
      const err = await e.embedTexts(["a"]).catch((x) => x);
      assert.ok(err instanceof GroveIndexError);
      assert.equal(err.code, "rate_limited");
      assert.equal(err.details?.retryAfterMs, 7000);
      assert.ok(!String(err.message + JSON.stringify(err.details)).includes(KEY));
    } finally {
      clearInterval(ticker);
      mock.timers.reset();
    }
    assert.ok(seen.length > 1, "the SDK retried");
  });

  it("sends a marengo3.5 text query as multi_input", async () => {
    const seen = stub(() => json({ data: [{ embedding: vec(512, 2) }] }));
    const e = hostedEmbedder({ ...opts, model: "marengo3.5", fetch: original });
    await e.embedTexts(["hello"]);
    const b = bodyOf(seen[0]!);
    assert.equal(b.model_name, "marengo3.5");
    assert.equal(b.input_type, "multi_input");
    assert.equal(b.multi_input.input_text, "hello");
  });

  it("offers jobs for the inputs the catalog lists", () => {
    assert.deepEqual(hostedEmbedder(opts).jobs?.inputs, ["audio", "video"]);
    assert.deepEqual(hostedEmbedder({ ...opts, model: "marengo3.5" }).jobs?.inputs, [
      "image",
      "audio",
      "video",
    ]);
    assert.equal(hostedEmbedder({ ...opts, inputs: ["text"] }).jobs, undefined);
    assert.equal(hostedEmbedder(opts).jobs?.pollIntervalMs, 5000);
    assert.equal(hostedEmbedder(opts).jobs?.timeoutMs, 3_600_000);
  });

  it("submits and polls an embed task at the documented paths", async () => {
    const seen = stub((s) =>
      s.url.endsWith("/embed-v2/tasks")
        ? json({ _id: "task1", status: "processing" })
        : json({
            _id: "task1",
            status: "ready",
            data: [
              { embedding: vec(512, 2), start_sec: 6, end_sec: 12 },
              { embedding: vec(512, 1), start_sec: 0, end_sec: 6 },
            ],
          }),
    );
    const e = hostedEmbedder({ ...opts, fetch: original });
    assert.ok(e.jobs);
    assert.equal(await e.jobs.submit("video", new Uint8Array([3, 3])), "task1");
    assert.equal(seen[0]!.url, "https://api.twelvelabs.io/v1.3/embed-v2/tasks");
    assert.equal(seen[0]!.headers.get("x-api-key"), KEY);
    assert.equal(bodyOf(seen[0]!).video.media_source.base64_string, "AwM=");
    const r = await e.jobs.poll("task1");
    assert.equal(seen[1]!.url, "https://api.twelvelabs.io/v1.3/embed-v2/tasks/task1");
    assert.equal(r.status, "ready");
    if (r.status === "ready") {
      assert.deepEqual(
        r.segments.map((x) => [x.startS, x.endS]),
        [
          [0, 6],
          [6, 12],
        ],
      );
      assert.ok(Math.abs(norm(r.segments[0]!.vector) - 1) < 1e-5);
    }
  });
});
