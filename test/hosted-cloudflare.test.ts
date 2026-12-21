import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostedEmbedder, type HostedOptions } from "../src/hosted/embedder.ts";
import replies from "./fixtures/hosted/cloudflare.json" with { type: "json" };

const env = {
  TOKEN: "fixture-token",
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_GATEWAY_ID: "test-gw",
};
const options = {
  route: "cloudflare",
  vendor: "qwen",
  model: "qwen3-embedding-0.6b",
  key: { keyEnv: "TOKEN" },
  env,
} satisfies HostedOptions;
const gemma = { ...options, vendor: "google", model: "embeddinggemma-2", dimension: 128 };

// The synthetic fixtures store only the nonzero prefix of each vector.
function replay(reply: unknown, status = 200) {
  const calls: Request[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push(new Request(url, init));
    return Response.json(reply, { status, headers: { "retry-after": "2" } });
  };
  return { calls, fetch };
}

describe("Cloudflare Workers AI", () => {
  it("routes each text through the named gateway with logging and cache disabled", async () => {
    const reply = structuredClone(replies.qwen);
    reply.result.data[0]!.push(...Array(1022).fill(0));
    const { calls, fetch } = replay(reply);
    const client = hostedEmbedder({ ...options, fetch });
    const vectors = await client.embedTexts(["first", "second"]);
    assert.equal(calls.length, 2);
    assert.equal(vectors.length, 2);
    assert.equal(vectors[0]!.length, 1024);
    assert.equal(vectors[0]![0], Math.fround(0.6));
    for (const call of calls) {
      assert.equal(call.method, "POST");
      assert.equal(call.redirect, "error");
      assert.equal(
        call.url,
        "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/qwen/qwen3-embedding-0.6b",
      );
      assert.equal(call.headers.get("authorization"), "Bearer fixture-token");
      assert.equal(call.headers.get("cf-aig-gateway-id"), "test-gw");
      assert.equal(call.headers.get("cf-aig-collect-log"), "false");
      assert.equal(call.headers.get("cf-aig-skip-cache"), "true");
    }
    assert.deepEqual(await Promise.all(calls.map((c) => c.json())), [
      { text: ["first"] },
      { text: ["second"] },
    ]);
    assert.equal(client.hosted.retention, "zero");
    assert.equal(client.embedImages, undefined);
  });

  it("sends Gemma text and inline media in one space under explicit provider terms", async () => {
    const reply = structuredClone(replies.gemma);
    reply.result.data[0]!.embedding.push(...Array(126).fill(0));
    const { calls, fetch } = replay(reply);
    const client = hostedEmbedder({
      ...gemma,
      fetch,
      retention: "provider-terms",
      accountIdEnv: "ACCOUNT",
      gatewayIdEnv: "GATEWAY",
      env: { ...env, ACCOUNT: "other", GATEWAY: "media" },
    });
    const vectors = [
      ...(await client.embedTexts(["example"])),
      ...(await client.embedImages!([Buffer.from([137, 80, 78, 71])])),
      ...(await client.embedAudio!([Buffer.from("RIFF0000WAVE")])),
      ...(await client.embedVideo!([Buffer.from("0000ftypmp42")])),
    ];
    assert.equal(vectors.length, 4);
    for (const vector of vectors) {
      assert.equal(vector.length, 128);
      assert.equal(vector[0], Math.fround(0.8));
    }
    assert.equal(client.hosted.retention, "provider-terms");
    assert.deepEqual(
      client.usage.map((x) => x.promptTokens),
      [17, 17, 17, 17],
    );
    for (const call of calls) {
      assert.equal(
        call.url,
        "https://api.cloudflare.com/client/v4/accounts/other/ai/run/@cf/google/embeddinggemma-2",
      );
      assert.equal(call.headers.get("cf-aig-gateway-id"), "media");
      assert.equal(call.headers.has("cf-aig-collect-log"), false);
      assert.equal(call.headers.has("cf-aig-skip-cache"), false);
    }
    const message = (part: unknown) => ({
      dimensions: 128,
      messages: [{ role: "user", content: [part] }],
    });
    assert.deepEqual(await Promise.all(calls.map((c) => c.json())), [
      { dimensions: 128, input: ["example"] },
      message({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } }),
      message({ type: "input_audio", input_audio: { format: "wav", data: "UklGRjAwMDBXQVZF" } }),
      message({ type: "video_url", video_url: { url: "data:video/mp4;base64,MDAwMGZ0eXBtcDQy" } }),
    ]);
  });

  it("rejects missing credentials, endpoint overrides and unsupported inputs before sending", () => {
    const { calls, fetch } = replay(null);
    for (const name of Object.keys(env)) {
      assert.throws(() => hostedEmbedder({ ...options, fetch, env: { ...env, [name]: "" } }), {
        code: "credential_missing",
      });
    }
    for (const change of [
      { baseURL: "https://example.invalid" },
      { model: "unknown", dimension: 1024 },
      { inputs: ["image"] },
      { env: { ...env, CLOUDFLARE_ACCOUNT_ID: "../other" } },
      { env: { ...env, CLOUDFLARE_GATEWAY_ID: "a\nb" } },
    ] satisfies Partial<HostedOptions>[]) {
      assert.throws(() => hostedEmbedder({ ...options, fetch, ...change }), {
        code: "invalid_input",
      });
    }
    assert.equal(calls.length, 0);
  });

  for (const [fixture, status, code] of [
    ["gateway", 401, "credential_missing"],
    ["token", 401, "credential_missing"],
    ["token", 403, "credential_missing"],
    ["model", 400, "invalid_input"],
    ["limit", 429, "rate_limited"],
    ["length", 413, "invalid_input"],
  ] as const) {
    it(`maps ${fixture} errors (HTTP ${status})`, async () => {
      const { fetch } = replay(replies[fixture], status);
      await assert.rejects(hostedEmbedder({ ...options, fetch }).embedTexts(["input"]), {
        code,
        ...(code === "credential_missing" && {
          hint:
            status === 401
              ? "set TOKEN to a valid Cloudflare API token with the AI Gateway Run permission"
              : "set TOKEN to a valid cloudflare API key",
          details: {
            route: options.route,
            vendor: options.vendor,
            model: options.model,
            keyEnv: "TOKEN",
            status,
          },
        }),
        ...(status === 429 && { details: { retryAfterMs: 2000 } }),
      });
    });
  }
});
