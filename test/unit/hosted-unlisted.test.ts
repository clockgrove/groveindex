import assert from "node:assert/strict";
import { test } from "node:test";
import { maxInputsFor } from "../../src/hosted/catalog.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { twelvelabs } from "../../src/hosted/routes/twelvelabs.ts";

const dimension = 256;
const embedding = Array(dimension).fill(1);
const options = {
  retention: "provider-terms",
  key: { keyEnv: "TEST_KEY" },
  env: { TEST_KEY: "test" },
  dimension,
} as const;

function unsupportedSize(model: string) {
  return (error: Error & { code?: string }) => {
    assert.equal(error.code, "invalid_input");
    assert.ok(error.message.includes(model));
    assert.ok(error.message.includes(String(dimension)));
    return true;
  };
}

const marengo = "marengo3.0";

function marengoRoute(dimension: number) {
  // The public embedder only exposes jobs for catalogue entries with job inputs.
  return twelvelabs({
    vendor: "twelvelabs",
    model: marengo,
    dimension,
    key: "test",
    baseUrl: "https://example.invalid",
    retention: "provider-terms",
    fetch,
  });
}

test("TwelveLabs sends marengo3.0 at 512 for embeddings and tasks", async (t) => {
  const names: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    names.push(JSON.parse(String(init.body)).model_name);
    return Response.json({
      data: [{ embedding: Array(512).fill(1) }],
      _id: "task",
      status: "processing",
    });
  });
  const embedder = hostedEmbedder({
    ...options,
    route: "twelvelabs",
    vendor: "twelvelabs",
    model: marengo,
    dimension: 512,
  });
  assert.equal((await embedder.embedTexts(["a"]))[0]!.length, 512);
  assert.equal(await marengoRoute(512).jobs!.submit("video", new Uint8Array([1])), "task");
  assert.deepEqual(names, [marengo, marengo]);
});

test("TwelveLabs refuses an unsupported dimension for embeddings and tasks", async (t) => {
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ embedding: Array(512).fill(1) }], _id: "task", status: "processing" }),
  );
  const embedder = hostedEmbedder({
    ...options,
    route: "twelvelabs",
    vendor: "twelvelabs",
    model: marengo,
  });
  await assert.rejects(embedder.embedTexts(["a"]), unsupportedSize(marengo));
  const client = marengoRoute(dimension);
  await assert.rejects(client.jobs!.submit("video", new Uint8Array([1])), unsupportedSize(marengo));
  assert.equal(send.mock.callCount(), 0);
});

test("Voyage multimodal refuses an unsupported dimension before sending", async (t) => {
  const model = "voyage-multimodal-3";
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const embedder = hostedEmbedder({
    ...options,
    route: "voyage",
    vendor: "voyage",
    model,
    inputs: ["text", "image"],
  });
  await assert.rejects(embedder.embedTexts(["a"]), unsupportedSize(model));
  assert.equal(send.mock.callCount(), 0);
});

test("TwelveLabs refuses an unsupported model before sending", async (t) => {
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ embedding }] }),
  );
  const embedder = hostedEmbedder({
    ...options,
    route: "twelvelabs",
    vendor: "twelvelabs",
    model: "marengo-future",
  });
  await assert.rejects(embedder.embedTexts(["a"]), {
    code: "invalid_input",
    message: "unsupported TwelveLabs model: marengo-future",
  });
  assert.equal(send.mock.callCount(), 0);
});

for (const [route, vendor, field, model = "embedding-preview", hosts = [vendor]] of [
  ["gateway", "alibaba", "dimensions", "qwen3-embedding-0.6b", ["deepinfra"]],
  ["gateway", "alibaba", "dimensions", "qwen3-embedding-4b", ["deepinfra"]],
  ["gateway", "alibaba", "dimensions", "qwen3-embedding-8b", ["deepinfra", "nebius"]],
  ["gateway", "amazon", "dimensions", "titan-embed-text-v2", ["bedrock"]],
  ["gateway", "cohere", "outputDimension"],
  ["gateway", "google", "outputDimensionality"],
  ["gateway", "mistral", "outputDimension", "codestral-embed"],
  ["gateway", "openai", "dimensions"],
  ["gateway", "perplexity", "dimensions", "pplx-embed-v1-4b"],
  ["gateway", "voyage", "outputDimension", "voyage-4"],
  ["cohere", "cohere", "output_dimension"],
  ["mistral", "mistral", "output_dimension", "codestral-embed"],
  ["voyage", "voyage", "output_dimension"],
] as const) {
  test(`${route}/${vendor} sends the requested dimension for an unlisted model ${model}`, async () => {
    let size: unknown;
    const embedder = hostedEmbedder({
      ...options,
      route,
      vendor,
      model,
      fetch: (async (input, init) => {
        const request = new Request(input, init);
        const body = (await request.json()) as {
          providerOptions?: Record<string, Record<string, number>>;
          output_dimension?: number;
        };
        if (route === "gateway") {
          assert.equal(request.headers.get("ai-model-id"), `${vendor}/${model}`);
          for (const host of hosts) {
            size = body.providerOptions?.[host]?.[field];
            assert.equal(size, dimension);
          }
          if (hosts[0] !== vendor) assert.equal(body.providerOptions?.[vendor], undefined);
          // A gateway that receives no size returns its model's default width.
          const vector = Array(typeof size === "number" ? size : 1024).fill(1);
          return Response.json({ embeddings: [vector], usage: { tokens: 1 } });
        }
        size = body.output_dimension;
        return Response.json(
          route === "cohere"
            ? {
                id: "a",
                embeddings: { float: [embedding] },
                meta: { api_version: { version: "2" }, billed_units: { input_tokens: 1 } },
              }
            : {
                id: "a",
                object: "list",
                data: [{ object: "embedding", embedding, index: 0 }],
                model,
                usage: { prompt_tokens: 1, total_tokens: 1 },
              },
        );
      }) as typeof fetch,
    });
    await embedder.embedTexts(["a"]);
    assert.equal(size, dimension);
  });
}

for (const [vendor, model] of [
  ["unknown", "embedding-preview"],
  ["constructor", "embedding-preview"],
  ["mistral", "mistral-embed"],
  ["openai", "text-embedding-ada-002"],
] as const) {
  test(`gateway refuses an unknown dimension option before sending (${vendor})`, async (t) => {
    assert.ok(Number.isInteger(maxInputsFor("gateway", vendor)));
    const send = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ embeddings: [embedding], usage: { tokens: 1 } }),
    );
    const embedder = hostedEmbedder({
      ...options,
      route: "gateway",
      vendor,
      model,
    });
    await assert.rejects(embedder.embedTexts(["a"]), unsupportedSize(`${vendor}/${model}`));
    assert.equal(send.mock.callCount(), 0);
  });
}
