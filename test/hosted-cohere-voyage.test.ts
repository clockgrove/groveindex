// biome-ignore-all lint/suspicious/noExplicitAny: recorded request bodies are free-form JSON
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { hostedEmbedder } from "../src/hosted/embedder.ts";

const SENTINEL = "sentinel-from-default-env";
const VARS = ["CO_API_KEY", "COHERE_API_KEY", "VOYAGE_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const v of VARS) {
    saved[v] = process.env[v];
    process.env[v] = SENTINEL;
  }
});
afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

interface Seen {
  url: string;
  auth: string | null;
  body: Record<string, any>;
}
function recorder(reply: (body: any, url: string) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: any, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = JSON.parse(await req.text());
    seen.push({ url: req.url, auth: req.headers.get("authorization"), body });
    return reply(body, req.url);
  }) as typeof fetch;
  return { seen, fetchFn };
}

const at = <T>(a: T[], i: number): T => {
  const v = a[i];
  if (v === undefined) throw new Error(`no item ${i}`);
  return v;
};
const vec = (n: number, v: number) => Array.from({ length: n }, () => v);
const cohereReply = (dim: number) => (b: any) =>
  json({
    id: "abc",
    embeddings: { float: (b.texts ?? b.inputs).map(() => vec(dim, 3)) },
    meta: { api_version: { version: "2" }, billed_units: { input_tokens: 1 } },
  });
const voyageReply = (dim: number) => (b: any) =>
  json({
    object: "list",
    data: b.input
      ? b.input.map((_: unknown, index: number) => ({
          object: "embedding",
          embedding: vec(dim, 3),
          index,
        }))
      : b.inputs.map((_: unknown, index: number) => ({
          object: "embedding",
          embedding: vec(dim, 3),
          index,
        })),
    model: b.model,
    usage: { total_tokens: 5 },
  });

async function withTickedBackoff<T>(run: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["setTimeout"] });
  const ticker = setInterval(() => mock.timers.tick(5000), 2);
  try {
    return await run();
  } finally {
    clearInterval(ticker);
    mock.timers.reset();
  }
}

const make = (
  route: "cohere" | "voyage",
  model: string,
  fetchFn: typeof fetch,
  dimension?: number,
) =>
  hostedEmbedder({
    route,
    vendor: route,
    model,
    ...(dimension === undefined ? {} : { dimension }),
    key: { keyEnv: "TEST_KEY" },
    env: { TEST_KEY: "secret-xyz" },
    fetch: fetchFn,
  });

describe("cohere route", () => {
  it("sends text with only the configured key, normalised, resized, and split at the limit", async () => {
    const { seen, fetchFn } = recorder(cohereReply(512));
    const e = make("cohere", "embed-v4.0", fetchFn, 512);
    const texts = Array.from({ length: 100 }, (_, i) => `t${i}`);
    const out = await e.embedTexts(texts);
    assert.equal(out.length, 100);
    assert.ok(Math.abs(Math.hypot(...at(out, 0)) - 1) < 1e-5);
    assert.deepEqual(
      seen.map((s) => s.body.texts.length),
      [96, 4],
    );
    for (const s of seen) {
      assert.equal(s.auth, "Bearer secret-xyz");
      assert.ok(s.url.startsWith("https://api.cohere.com/v2/embed"));
      assert.equal(s.body.model, "embed-v4.0");
      assert.equal(s.body.input_type, "search_document");
      assert.deepEqual(s.body.embedding_types, ["float"]);
      assert.equal(s.body.output_dimension, 512);
    }
  });

  it("sends images as data URIs and leaves the dimension alone on a fixed model", async () => {
    const { seen, fetchFn } = recorder(cohereReply(1536));
    const e = make("cohere", "embed-v4.0", fetchFn);
    assert.ok(e.embedImages);
    await e.embedImages([PNG]);
    assert.equal(at(seen, 0).body.input_type, "search_document");
    assert.deepEqual(at(seen, 0).body.inputs, [
      {
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}` },
          },
        ],
      },
    ]);
    assert.equal(at(seen, 0).auth, "Bearer secret-xyz");

    const fixed = recorder(cohereReply(1024));
    await make("cohere", "embed-english-v3.0", fixed.fetchFn).embedTexts(["a"]);
    assert.equal(at(fixed.seen, 0).body.output_dimension, undefined);
  });

  it("a text-only model takes no images", () => {
    const e = make("cohere", "embed-english-v3.0", recorder(cohereReply(1024)).fetchFn);
    assert.equal(e.embedImages, undefined);
  });

  it("surfaces a repeated 429 as rate_limited with retryAfterMs", async () => {
    let calls = 0;
    const { fetchFn } = recorder(() => {
      calls++;
      return json({ message: "slow down" }, { status: 429, headers: { "retry-after": "2" } });
    });
    const e = make("cohere", "embed-v4.0", fetchFn);
    await withTickedBackoff(() =>
      assert.rejects(
        e.embedTexts(["a"]),
        (err: { code?: string; details?: { retryAfterMs?: number } }) => {
          assert.equal(err.code, "rate_limited");
          assert.equal(err.details?.retryAfterMs, 2000);
          assert.ok(!JSON.stringify(err).includes("secret-xyz"));
          return true;
        },
      ),
    );
    assert.equal(calls, 3);
  });
});

describe("a model outside the catalog", () => {
  it("embeds the images the caller declared on the cohere route", async () => {
    const { seen, fetchFn } = recorder(cohereReply(512));
    const e: any = hostedEmbedder({
      route: "cohere",
      vendor: "cohere",
      model: "embed-v9.9-preview",
      dimension: 512,
      inputs: ["text", "image"],
      key: { keyEnv: "TEST_KEY" },
      env: { TEST_KEY: "secret-xyz" },
      fetch: fetchFn,
    });
    const out = await e.embedImages([PNG]);
    assert.equal(out.length, 1);
    assert.equal(seen.length, 1);
    assert.equal(at(seen, 0).body.inputs.length, 1);
  });

  it("embeds the images the caller declared on the voyage route", async () => {
    const { seen, fetchFn } = recorder(voyageReply(1024));
    const e: any = hostedEmbedder({
      route: "voyage",
      vendor: "voyage",
      model: "voyage-multimodal-9-preview",
      dimension: 1024,
      inputs: ["text", "image"],
      key: { keyEnv: "TEST_KEY" },
      env: { TEST_KEY: "secret-xyz" },
      fetch: fetchFn,
    });
    const out = await e.embedImages([PNG]);
    assert.equal(out.length, 1);
    assert.ok(at(seen, 0).url.endsWith("/multimodalembeddings"));
  });
});

describe("voyage route", () => {
  it("embeds text with a text model, split at the limit, never taking images", async () => {
    const { seen, fetchFn } = recorder(voyageReply(256));
    const e = make("voyage", "voyage-3.5", fetchFn, 256);
    assert.equal(e.embedImages, undefined);
    const out = await e.embedTexts(Array.from({ length: 129 }, (_, i) => `t${i}`));
    assert.equal(out.length, 129);
    assert.ok(Math.abs(Math.hypot(...at(out, 0)) - 1) < 1e-5);
    assert.deepEqual(
      seen.map((s) => s.body.input.length),
      [128, 1],
    );
    assert.ok(at(seen, 0).url.startsWith("https://api.voyageai.com/v1/embeddings"));
    assert.equal(at(seen, 0).auth, "Bearer secret-xyz");
    assert.equal(at(seen, 0).body.output_dimension, 256);
    assert.equal(at(seen, 0).body.model, "voyage-3.5");
  });

  it("a multimodal model embeds text and image as content lists", async () => {
    const { seen, fetchFn } = recorder(voyageReply(1024));
    const e = make("voyage", "voyage-multimodal-3", fetchFn);
    assert.ok(e.embedImages);
    await e.embedTexts(["hello"]);
    await e.embedImages([PNG]);
    assert.ok(at(seen, 0).url.endsWith("/multimodalembeddings"));
    assert.deepEqual(at(seen, 0).body.inputs, [{ content: [{ type: "text", text: "hello" }] }]);
    assert.deepEqual(at(seen, 1).body.inputs, [
      {
        content: [
          {
            type: "image_base64",
            image_base64: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
          },
        ],
      },
    ]);
    assert.equal(at(seen, 1).auth, "Bearer secret-xyz");
  });

  it("surfaces a repeated 429 as rate_limited with retryAfterMs", async () => {
    const { seen, fetchFn } = recorder(() =>
      json({ detail: "rate" }, { status: 429, headers: { "retry-after": "3" } }),
    );
    const e = make("voyage", "voyage-3.5", fetchFn);
    await withTickedBackoff(() =>
      assert.rejects(
        e.embedTexts(["a"]),
        (err: { code?: string; details?: { retryAfterMs?: number } }) => {
          assert.equal(err.code, "rate_limited");
          assert.equal(err.details?.retryAfterMs, 3000);
          return true;
        },
      ),
    );
    assert.equal(seen.length, 3);
  });
});
