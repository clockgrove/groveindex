import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { withDeadline } from "../../src/deadline.ts";
import type { GroveIndexError } from "../../src/errors.ts";
import { normalize } from "../../src/embedder.ts";
import { hostedEmbedder, type HostedOptions } from "../../src/hosted/embedder.ts";
import { operate, Operation } from "../../src/telemetry.ts";
import recording from "../fixtures/hosted/cloudflare-recorded.json" with { type: "json" };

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

const { replies } = recording;
function media(path: string) {
  return readFileSync(new URL(`../fixtures/hosted/${path}`, import.meta.url));
}

function replay(...responses: { body: unknown; status: number }[]) {
  const calls: Request[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push(new Request(url, init));
    const response = responses.shift();
    assert.ok(response);
    return Response.json(response.body, {
      status: response.status,
      headers: { "retry-after": "0.02" },
    });
  };
  return { calls, fetch };
}

describe("Cloudflare Workers AI", () => {
  it("routes each text through the named gateway with logging and cache disabled", async () => {
    const reply = replies["qwen-ok"];
    const { calls, fetch } = replay(reply, reply);
    const client = hostedEmbedder({ ...options, fetch });
    const vectors = await client.embedTexts(["first", "second"]);
    assert.equal(calls.length, 2);
    assert.equal(vectors.length, 2);
    assert.equal(vectors[0]!.length, 1024);
    const expected = normalize(Float32Array.from(reply.body.result.data[0]!));
    assert.deepEqual(vectors, [expected, expected]);
    assert.deepEqual(
      client.usage.map((x) => x.promptTokens),
      [2, 2],
    );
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
      reply.request.body,
      { text: ["second"] },
    ]);
    assert.equal(client.hosted.retention, "zero");
    assert.equal(client.embedImages, undefined);
  });

  it("sends Gemma text and inline media in one space under explicit provider terms", async () => {
    const text = replies["gemma-text"];
    const image = media(replies["gemma-image"].request.media);
    const audio = media(replies["gemma-audio"].request.media);
    const video = media(replies["gemma-video"].request.media);
    const captures = [text, replies["gemma-image"], replies["gemma-audio"], replies["gemma-video"]];
    const { calls, fetch } = replay(...captures);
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
      ...(await client.embedImages!([image])),
      ...(await client.embedAudio!([audio])),
      ...(await client.embedVideo!([video])),
    ];
    assert.equal(vectors.length, 4);
    for (const vector of vectors) {
      assert.equal(vector.length, 128);
    }
    assert.deepEqual(
      vectors,
      captures.map(({ body }) => normalize(Float32Array.from(body.result.data[0]!.embedding))),
    );
    assert.equal(client.hosted.retention, "provider-terms");
    assert.deepEqual(
      client.usage.map((x) => x.promptTokens),
      [3, 258, 27, 123],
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
      text.request.body,
      message({
        type: "image_url",
        image_url: { url: `data:image/png;base64,${image.toString("base64")}` },
      }),
      message({
        type: "input_audio",
        input_audio: { format: "wav", data: audio.toString("base64") },
      }),
      message({
        type: "video_url",
        video_url: { url: `data:video/mp4;base64,${video.toString("base64")}` },
      }),
    ]);
  });

  it("rejects missing credentials, endpoint overrides and unsupported inputs before sending", () => {
    const { calls, fetch } = replay();
    for (const name of Object.keys(env)) {
      assert.throws(() => hostedEmbedder({ ...options, fetch, env: { ...env, [name]: "" } }), {
        code: "credential_missing",
      });
    }
    for (const change of [
      { baseUrl: "https://example.invalid" },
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

  it("refuses the silently truncated Qwen input before sending any text", async () => {
    const reply = replies["too-long-qwen"];
    assert.equal(reply.status, 200);
    assert.equal(reply.body.result.data.length, 1);
    const { calls, fetch } = replay(reply);
    const client = hostedEmbedder({ ...options, fetch });
    const long = "lorem ipsum dolor sit amet ".repeat(20000);
    await assert.rejects(client.embedTexts(["short", long]), {
      code: "invalid_input",
      message: "Cloudflare input too long",
      details: { contextTokens: 8192, count: 100003, unit: "tokens" },
    });
    assert.equal(calls.length, 0);
  });

  it("counts BGE tokens including CLS and SEP before dispatch, even above 512 bytes", async () => {
    const { calls, fetch } = replay(replies.unauthorized, replies.unauthorized);
    const client = hostedEmbedder({ ...options, vendor: "baai", model: "bge-base-en-v1.5", fetch });
    const words = (n: number) => Array(n).fill("hello").join(" ");
    for (const text of [words(100), words(510)]) {
      await assert.rejects(client.embedTexts([text]), { code: "credential_missing" });
      assert.deepEqual(await calls.at(-1)!.json(), { text: [text], pooling: "cls" });
    }
    await assert.rejects(client.embedTexts([words(511)]), {
      code: "invalid_input",
      details: { contextTokens: 512, count: 513, unit: "tokens" },
    });
    assert.equal(calls.length, 2);
  });

  it("counts supplementary Chinese characters separately before BGE Base dispatch", async () => {
    const { calls, fetch } = replay(replies.unauthorized);
    const client = hostedEmbedder({ ...options, vendor: "baai", model: "bge-base-en-v1.5", fetch });
    await assert.rejects(client.embedTexts(["𠮷a ".repeat(256)]), {
      code: "invalid_input",
      message: "Cloudflare input too long",
      details: { contextTokens: 512, count: 514, unit: "tokens" },
    });
    assert.equal(calls.length, 0);
  });

  it("rejects oversized BGE-M3 input with a typed error before dispatch", async () => {
    const { calls, fetch } = replay(replies.unauthorized);
    const client = hostedEmbedder({ ...options, vendor: "baai", model: "bge-m3", fetch });
    await assert.rejects(client.embedTexts(["é".repeat(150000)]), {
      code: "invalid_input",
      message: "Cloudflare input too long",
    });
    assert.equal(calls.length, 0);
  });

  it("preflights the other BGE and PLaMo models offline", async () => {
    for (const [vendor, model] of [
      ["baai", "bge-small-en-v1.5"],
      ["baai", "bge-large-en-v1.5"],
      ["baai", "bge-m3"],
      ["pfnet", "plamo-embedding-1b"],
    ] as const) {
      const { calls, fetch } = replay(replies.unauthorized);
      const client = hostedEmbedder({ ...options, vendor, model, fetch });
      await assert.rejects(client.embedTexts(["example"]), { code: "credential_missing" });
      assert.equal(calls.length, 1);
    }
  });

  it("checks Qwen tokens or an explicit counter against the catalog limit", async () => {
    const { calls, fetch } = replay(replies["qwen-ok"], replies["qwen-ok"]);
    const client = hostedEmbedder({ ...options, fetch });
    const boundary = "é".repeat(8191);
    await client.embedTexts([boundary]);
    await assert.rejects(client.embedTexts([boundary + "x"]), {
      code: "invalid_input",
      details: { contextTokens: 8192, count: 8193, unit: "tokens" },
    });
    const counted = hostedEmbedder({ ...options, fetch, countTokens: (text) => text.length });
    await counted.embedTexts([boundary + "x"]);
    await assert.rejects(counted.embedTexts([boundary + "xx"]), {
      code: "invalid_input",
      details: { contextTokens: 8192, count: 8193, unit: "tokens" },
    });
    const invalid = hostedEmbedder({ ...options, fetch, countTokens: () => Number.NaN });
    await assert.rejects(invalid.embedTexts(["x"]), { code: "invalid_input" });
    assert.equal(calls.length, 2);
  });

  it("maps recorded Gemma context overflow (HTTP 400, code 8007)", async () => {
    const { fetch } = replay(replies["too-long-gemma"]);
    await assert.rejects(hostedEmbedder({ ...gemma, fetch }).embedTexts(["x"]), {
      code: "invalid_input",
      message: "Cloudflare input too long",
      details: { status: 400, code: 8007 },
    });
  });

  it("tries again when the service fails, at most twice", async () => {
    const down = { status: 500, body: null };
    const { calls, fetch } = replay(down, replies["qwen-ok"], down, down, down);
    const client = hostedEmbedder({ ...options, fetch });
    assert.equal((await client.embedTexts(["x"])).length, 1);
    assert.equal(calls.length, 2);
    await assert.rejects(client.embedTexts(["x"]), {
      code: "remote_failed",
      details: { route: "cloudflare", vendor: "qwen", model: "qwen3-embedding-0.6b", status: 500 },
    });
    assert.equal(calls.length, 5);
  });

  it("counts what it sends again, and does not wait past a deadline", async () => {
    const down = { status: 500, body: null };
    const { calls, fetch } = replay(down, replies["qwen-ok"]);
    const op = new Operation();
    await operate(op, () => hostedEmbedder({ ...options, fetch }).embedTexts(["x"]));
    assert.equal(calls.length, 2);
    assert.equal(op.retries, 1);

    let sent = 0;
    const busy = hostedEmbedder({
      ...options,
      fetch: async () => {
        sent++;
        return new Response(null, { status: 429, headers: { "retry-after": "20" } });
      },
    });
    const began = performance.now();
    await assert.rejects(
      withDeadline({ deadlineMs: 5000 }, () => busy.embedTexts(["x"])),
      { code: "rate_limited", details: { retryAfterMs: 20_000 } },
    );
    assert.equal(sent, 1);
    assert.ok(performance.now() - began < 3000);

    // A caller that goes away during the wait: nothing more is sent.
    const gone = new AbortController();
    const again = replay({ status: 500, body: null }, replies["qwen-ok"]);
    const leaving = withDeadline({ signal: gone.signal }, () =>
      hostedEmbedder({ ...options, fetch: again.fetch }).embedTexts(["x"]),
    );
    setTimeout(() => gone.abort(), 5);
    await assert.rejects(leaving, { code: "deadline_exceeded" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(again.calls.length, 1);
  });

  for (const [fixture, code] of [
    ["qwen-badinput", 3030],
    ["unknown-model", 7000],
  ] as const) {
    it(`maps recorded ${fixture} errors (HTTP 400)`, async () => {
      const { fetch } = replay(replies[fixture]);
      await assert.rejects(hostedEmbedder({ ...options, fetch }).embedTexts(["x"]), {
        code: "invalid_input",
        details: { status: 400, code },
      });
    });
  }

  for (const [fixture, response, code] of [
    ["gateway", replies.unauthorized, "credential_missing"],
    // Supplemental HTTP cases absent from the recording.
    ["bare 401", { status: 401, body: null }, "credential_missing"],
    ["token", { status: 403, body: replies.unauthorized.body }, "credential_missing"],
    // Constructed from the recorded Cloudflare v4 error envelope, with Retry-After from replay.
    [
      "limit",
      {
        status: 429,
        body: { success: false, errors: [{ code: 1015, message: "Rate limited" }], result: null },
      },
      "rate_limited",
    ],
  ] as const) {
    const { status } = response;
    it(`maps ${fixture} errors (HTTP ${status})`, async (t) => {
      // Only a 429 is tried again.
      const { calls, fetch } = replay(response, response, response);
      t.after(() => assert.equal(calls.length, status === 429 ? 3 : 1));
      await assert.rejects(hostedEmbedder({ ...options, fetch }).embedTexts(["x"]), {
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
        ...(status === 429 && { details: { retryAfterMs: 20 } }),
      });
    });
  }
});

describe("Vendor models through Cloudflare AI Gateway", () => {
  const google = {
    ...options,
    vendor: "google",
    model: "gemini-embedding-2",
    retention: "provider-terms",
  } as const;

  it("sends Google's request to the gateway, with the Cloudflare token only", async () => {
    const values = (n: number) => [n, ...Array(767).fill(0)];
    const { calls, fetch } = replay(
      { status: 200, body: { embeddings: [{ values: values(1) }, { values: values(2) }] } },
      { status: 200, body: { embedding: { values: values(3) } } },
    );
    const gemini = hostedEmbedder({ ...google, dimension: 768, fetch });
    assert.equal((await gemini.embedTexts(["a", "b"])).length, 2);
    const image = media(replies["gemma-image"].request.media);
    assert.equal((await gemini.embedImages!([image]))[0]!.length, 768);
    const at =
      "https://gateway.ai.cloudflare.com/v1/acct/test-gw/google-ai-studio/v1beta/models/gemini-embedding-2";
    assert.deepEqual(
      calls.map((c) => c.url),
      [`${at}:batchEmbedContents`, `${at}:embedContent`],
    );
    for (const call of calls) {
      assert.equal(call.redirect, "error");
      assert.equal(call.headers.get("cf-aig-authorization"), "Bearer fixture-token");
      assert.equal(call.headers.has("x-goog-api-key"), false);
    }
    // biome-ignore lint/suspicious/noExplicitAny: a request body is free-form JSON
    const picture: any = await calls[1]!.json();
    assert.equal(picture.content.parts[0].inlineData.data, image.toString("base64"));
  });

  it("sends OpenAI's request to the gateway, with the Cloudflare token only", async () => {
    const { calls, fetch } = replay({
      status: 200,
      body: {
        object: "list",
        model: "text-embedding-3-large",
        data: [{ object: "embedding", index: 0, embedding: [1, ...Array(255).fill(0)] }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      },
    });
    const model = "text-embedding-3-large";
    const client = hostedEmbedder({ ...google, vendor: "openai", model, dimension: 256, fetch });
    assert.equal((await client.embedTexts(["a"]))[0]!.length, 256);
    const [call] = calls;
    assert.equal(call!.url, "https://gateway.ai.cloudflare.com/v1/acct/test-gw/openai/embeddings");
    assert.equal(call!.headers.get("cf-aig-authorization"), "Bearer fixture-token");
    assert.equal(call!.headers.has("authorization"), false);
    const { input, dimensions } = (await call!.json()) as { input: string[]; dimensions: number };
    assert.deepEqual([input, dimensions], [["a"], 256]);
  });

  it("needs provider terms, said before anything is sent", () => {
    assert.throws(() => hostedEmbedder({ ...google, retention: undefined }), {
      code: "invalid_input",
      details: { option: "retention", route: "cloudflare" },
    });
  });

  it("says why the gateway or Google refused", async () => {
    // The gateway's own words, from a request with no key stored.
    const message =
      "No provider credentials were supplied, and Unified Billing does not support the 'gemini-embedding-2' model for google-ai-studio. Pass your provider API key or store one as a provider key (BYOK).";
    const { calls, fetch } = replay(
      { status: 403, body: { success: false, error: [{ code: 2049, message }] } },
      { status: 400, body: { error: { message: "API key not valid", status: "API_KEY_INVALID" } } },
    );
    const client = hostedEmbedder({ ...google, fetch });
    await assert.rejects(client.embedTexts(["a"]), {
      code: "remote_failed",
      message: `Cloudflare AI Gateway refused the request: ${message}`,
      details: { status: 403, code: 2049 },
      hint: "store your google key in the gateway's Provider Keys",
    });
    await assert.rejects(client.embedTexts(["a"]), {
      code: "credential_missing",
      hint: /TOKEN.*check the google key stored in the gateway/,
    });
    assert.equal(calls.length, 2);
  });

  it("passes on what the gateway says in any other refusal", async () => {
    const refusal = (status: number, code: number, message: string) => ({
      status,
      body: { success: false, error: [{ code, message }] },
    });
    const down = refusal(503, 7005, "Temporarily unavailable");
    const { calls, fetch } = replay(
      refusal(404, 2001, "Please configure AI Gateway"),
      ...[down, down, down],
    );
    const client = hostedEmbedder({ ...google, fetch, dimension: 768 });
    await assert.rejects(client.embedTexts(["a"]), {
      code: "remote_failed",
      message: "Cloudflare AI Gateway refused the request: Please configure AI Gateway",
      details: { status: 404, code: 2001 },
    });
    // Sent again twice, as any failure of a service.
    await assert.rejects(client.embedTexts(["a"]), (err: GroveIndexError) => {
      assert.equal(err.code, "remote_failed");
      assert.equal(err.details.status, 503);
      assert.match(err.message, /refused the request: Temporarily unavailable/);
      return true;
    });
    assert.equal(calls.length, 4);
  });
});
