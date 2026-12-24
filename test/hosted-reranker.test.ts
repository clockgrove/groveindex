import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { GroveIndexError } from "../src/errors.ts";
import {
  HOSTED_RERANKERS,
  type HostedRerankerName,
  hostedReranker,
} from "../src/hosted/reranker.ts";
import { LocalIndex } from "../src/local.ts";
import type { Reranker } from "../src/rerank.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const env = { AI_GATEWAY_API_KEY: "k" };

type Sent = { query?: string; providerOptions: { gateway: unknown } };

/** A gateway that answers one request and keeps what it was sent. */
function gateway(answer: (body: Sent) => unknown, status = 200) {
  const sent: { url: string; body: Sent; key: string | null }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ url: String(url), body, key: new Headers(init.headers).get("authorization") });
    return Response.json(answer(body), { status });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

async function openWith(t: TestContext, reranker?: Reranker) {
  const dir = await tempDir("hosted-reranker");
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    ...(reranker && { reranker }),
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  return index;
}

it("asks a reranking model for scores in the given order, under the provider's terms", async () => {
  const { sent, fetch } = gateway(() => ({
    ranking: [
      { index: 1, relevanceScore: 0.9 },
      { index: 0, relevanceScore: 0.2 },
    ],
    providerMetadata: { gateway: { cost: "0.00002" } },
  }));
  const usage: unknown[] = [];
  const score = hostedReranker("voyage", {
    env,
    fetch,
    retention: "provider-terms",
    onUsage: (u) => usage.push(u),
  });
  assert.deepEqual(await score("q", ["a", "b"]), [0.2, 0.9]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.key, "Bearer k");
  assert.equal(sent[0]?.body.query, "q");
  assert.deepEqual(sent[0]?.body.providerOptions.gateway, { disallowPromptTraining: true });
  assert.deepEqual(usage, [{ model: "voyage/rerank-3", count: 2, usd: 0.00002 }]);
});

it("asks a decision model one question per passage, with zero retention", async () => {
  const { sent, fetch } = gateway(() => ({
    answers: {
      p0: { type: "boolean", probability: 0.1 },
      p1: { type: "boolean", probability: 0.8 },
    },
  }));
  assert.deepEqual(await hostedReranker("jev", { env, fetch })("q", ["a", "b"]), [0.1, 0.8]);
  // The gateway answers decisions at this version of its address, and at no older one.
  assert.equal(sent[0]?.url, "https://ai-gateway.vercel.sh/v4/ai/decision-model");
  assert.deepEqual(sent[0]?.body.providerOptions.gateway, {
    zeroDataRetention: true,
    disallowPromptTraining: true,
  });
});

interface CloudflareBody {
  model: string;
  input: { state: { passages: string[] } };
}

/** A service that gives every request the same kind of answer and keeps what it was sent. */
function service<T = unknown>(answer: (body: T) => unknown, status = 200) {
  const sent: { url: string; headers: Headers; body: T }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = (await request.json()) as T;
    sent.push({ url: request.url, headers: request.headers, body });
    return Response.json(answer(body), { status });
  };
  return { sent, fetch };
}

it("asks an OpenRouter reranking model at its one provider, in the given order", async () => {
  // The documented reply: https://openrouter.ai/openapi.json, POST /rerank.
  const { sent, fetch } = service(() => ({
    id: "gen-rerank-1234567890-abc",
    model: "cohere/rerank-5-pro",
    provider: "Cohere",
    results: [
      { document: { text: "b" }, index: 1, relevance_score: 0.98 },
      { document: { text: "a" }, index: 0, relevance_score: 0.1 },
    ],
    usage: { cost: 0.001, search_units: 1, total_tokens: 150 },
  }));
  const usage: unknown[] = [];
  const score = hostedReranker("openrouter/cohere/rerank-5-pro", {
    env: { OPENROUTER_API_KEY: "k" },
    fetch,
    onUsage: (u) => usage.push(u),
  });
  assert.equal(score.hosted?.id, "openrouter/cohere/rerank-5-pro");
  assert.deepEqual(await score("q", ["a", "b"]), [0.1, 0.98]);
  assert.equal(sent[0]?.url, "https://openrouter.ai/api/v1/rerank");
  assert.equal(sent[0]?.headers.get("authorization"), "Bearer k");
  assert.deepEqual(sent[0]?.body, {
    model: "cohere/rerank-5-pro",
    query: "q",
    documents: ["a", "b"],
    provider: { only: ["cohere"], allow_fallbacks: false, zdr: true },
  });
  assert.deepEqual(usage, [
    { model: "cohere/rerank-5-pro", count: 2, promptTokens: 150, usd: 0.001 },
  ]);
});

it("asks Jev on OpenRouter one question per passage", async () => {
  // The documented reply: https://openrouter.ai/openapi.json, POST /decisions.
  const { sent, fetch } = service(() => ({
    model: "typesafe/jev-1.16",
    provider: "TypeSafe",
    answers: { p0: { type: "noul", noul: 0.05 }, p1: { type: "noul", noul: 0.9 } },
    usage: { input_tokens: 420, output_tokens: 40, cost: 0.00002 },
  }));
  const usage: unknown[] = [];
  const score = hostedReranker("openrouter/typesafe/jev-1.16", {
    env: { OPENROUTER_API_KEY: "k" },
    fetch,
    retention: "provider-terms",
    onUsage: (u) => usage.push(u),
  });
  assert.deepEqual(await score("q", ["a", "b"]), [0.05, 0.9]);
  assert.equal(sent[0]?.url, "https://openrouter.ai/api/v1/decisions");
  assert.deepEqual(sent[0]?.body, {
    model: "typesafe/jev-1.16",
    provider: { only: ["typesafe"], allow_fallbacks: false },
    state: { query: "q", passages: ["a", "b"] },
    questions: {
      p0: { type: "noul", instructions: "Does passages[0] contain the answer to the query?" },
      p1: { type: "noul", instructions: "Does passages[1] contain the answer to the query?" },
    },
  });
  assert.deepEqual(usage, [
    { model: "typesafe/jev-1.16", count: 2, promptTokens: 420, usd: 0.00002 },
  ]);
});

it("sends a space for a hit without text, which Voyage refuses when empty", async () => {
  const { sent, fetch } = gateway(() => ({
    ranking: [
      { index: 0, relevanceScore: 0.9 },
      { index: 1, relevanceScore: 0.2 },
    ],
  }));
  const score = hostedReranker("voyage", { env, fetch, retention: "provider-terms" });
  assert.deepEqual(await score("q", ["a", ""]), [0.9, 0.2]);
  assert.match(JSON.stringify(sent[0]?.body), /\["a"," "\]/);

  const openrouter = service<{ documents: string[] }>(() => ({
    model: "mongodb/rerank-3",
    results: [
      { document: { text: "a" }, index: 0, relevance_score: 0.9 },
      { document: { text: " " }, index: 1, relevance_score: 0.2 },
    ],
  }));
  const other = hostedReranker("openrouter/mongodb/rerank-3", {
    env: { OPENROUTER_API_KEY: "k" },
    fetch: openrouter.fetch,
    retention: "provider-terms",
  });
  assert.deepEqual(await other("q", ["a", ""]), [0.9, 0.2]);
  assert.deepEqual(openrouter.sent[0]?.body.documents, ["a", " "]);
});

for (const [failure, status, headers, requests] of [
  ["keeps failing", 500, {}, 2],
  ["asks for a long wait", 429, { "retry-after": "60" }, 1],
] as const) {
  it(`gives up on OpenRouter soon when it ${failure}`, async (t) => {
    let sent = 0;
    const fetch: typeof globalThis.fetch = async () => {
      sent++;
      return Response.json({ error: { code: status, message: "down" } }, { status, headers });
    };
    const name = "openrouter/cohere/rerank-5-pro";
    const index = await openWith(
      t,
      hostedReranker(name, { env: { OPENROUTER_API_KEY: "k" }, fetch, timeoutMs: 60_000 }),
    );
    await index.put({ id: "a", markdown: "garden plant" });
    const start = performance.now();
    const { hits, reranked } = await index.find({ words: "garden" });
    assert.ok(performance.now() - start < 5000);
    assert.equal(hits.length, 1);
    assert.deepEqual(reranked, { by: name, error: "rerank_failed" });
    assert.equal(sent, requests);
  });
}

const cloudflare = {
  env: { CLOUDFLARE_API_TOKEN: "k", CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gw" },
  retention: "provider-terms",
} as const;

it("splits the passages over requests that each fit Jev's context on Cloudflare", async () => {
  // The documented reply, https://developers.cloudflare.com/ai/models/typesafe/jev-1.14.0/, in the
  // REST API's envelope. Each passage starts with its own place in the ranking.
  const { sent, fetch } = service<CloudflareBody>(({ input }) => ({
    result: {
      model: "jev-1.14.0",
      answers: Object.fromEntries(
        input.state.passages.map((text: string, i: number) => [
          `p${i}`,
          { type: "noul", noul: Number.parseInt(text, 10) / 100 },
        ]),
      ),
      usage: { input_tokens: 426, output_tokens: 73 },
    },
    success: true,
    errors: [],
    messages: [],
  }));
  const usage: { count: number }[] = [];
  const score = hostedReranker("cloudflare/typesafe/jev-1.14.0", {
    ...cloudflare,
    fetch,
    onUsage: (u) => usage.push(u),
  });
  const texts = Array.from({ length: 80 }, (_, i) => `${i} ${"å".repeat(500)}`);
  texts[7] = `7 ${"å".repeat(40_000)}`;
  assert.deepEqual(
    await score("q", texts),
    texts.map((_, i) => i / 100),
  );
  assert.ok(sent.length > 1);
  for (const { url, headers, body } of sent) {
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/acct/ai/run");
    assert.equal(headers.get("cf-aig-gateway-id"), "gw");
    assert.equal(body.model, "typesafe/jev-1.14.0");
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 32_000);
  }
  assert.equal(
    usage.reduce((sum, { count }) => sum + count, 0),
    80,
  );
  assert.deepEqual(usage[0], { ...usage[0], promptTokens: 426 });
});

it("scores every hosted reranker in the workflow, allowing retention only where it must", () => {
  const url = new URL("../.github/workflows/reranker-bench.yml", import.meta.url);
  const entries = readFileSync(url, "utf8").matchAll(
    /- reranker: (\S+\/\S+)\n( +retention: allow)?/g,
  );
  assert.deepEqual(
    Object.fromEntries(Array.from(entries, ([, name, allow]) => [name, allow === undefined])),
    Object.fromEntries(
      Object.entries(HOSTED_RERANKERS).map(([name, info]) => [name, info.zeroRetention]),
    ),
  );
});

for (const [name, options] of [
  ["openrouter/cohere/rerank-5-pro", { env: { OPENROUTER_API_KEY: "k" } }],
  ["cloudflare/typesafe/jev-1.14.0", cloudflare],
] as const) {
  it(`keeps the order when ${name} fails or takes too long`, async (t) => {
    const down = service(() => ({ error: { code: 400, message: "down" } }), 400);
    const never: typeof globalThis.fetch = (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    for (const [reranker, error] of [
      [hostedReranker(name, { ...options, fetch: down.fetch }), "rerank_failed"],
      [hostedReranker(name, { ...options, fetch: never, timeoutMs: 20 }), "deadline_exceeded"],
    ] as const) {
      const index = await openWith(t, reranker);
      await index.put([
        { id: "a", markdown: "garden plant" },
        { id: "b", markdown: "garden" },
      ]);
      const { hits, reranked } = await index.find({ words: "garden" });
      assert.equal(hits.length, 2);
      assert.deepEqual(reranked, { by: name, error });
    }
  });
}

it("refuses an unknown name, a missing key, and a model without zero retention", () => {
  assert.throws(() => hostedReranker("other" as HostedRerankerName, { env }), {
    code: "invalid_input",
  });
  assert.throws(() => hostedReranker("jev", { env: {} }), { code: "credential_missing" });
  assert.throws(() => hostedReranker("jev", { env: { OPENROUTER_API_KEY: "k" } }), {
    code: "credential_missing",
  });
  for (const name of ["voyage", "openrouter/mongodb/rerank-3", "cloudflare/typesafe/jev-1.14.0"]) {
    assert.throws(
      () =>
        hostedReranker(name as HostedRerankerName, {
          env: { ...cloudflare.env, ...env, OPENROUTER_API_KEY: "k" },
        }),
      (error: GroveIndexError) => error.details.option === "retention",
    );
  }
});

it("makes a document's best passage the hit", async (t) => {
  const reranker: Reranker = Object.assign(
    async (_: string, texts: string[]) => texts.map((text) => Number(text.includes("needle"))),
    { passages: 4, hosted: { id: "scripted" } },
  );
  const index = await openWith(t, reranker);
  const filler = "garden ".repeat(200);
  await index.put([
    { id: "a", markdown: `# One\n\n${filler}` },
    { id: "b", markdown: `# One\n\n${filler}\n\n# Two\n\ngarden needle` },
  ]);
  const { hits, reranked } = await index.find({ words: "garden" });
  assert.equal(hits[0]?.id, "b");
  assert.match(hits[0]?.text ?? "", /needle/);
  assert.deepEqual(hits[0]?.anchor, { section: ["Two"] });
  assert.deepEqual(reranked, { by: "scripted" });
  assert.deepEqual(
    hits.map((h) => h.id),
    ["b", "a"],
  );
});

it("keeps the fused order and says so when the service fails", async (t) => {
  const { fetch } = gateway(() => ({ error: { message: "down", type: "x" } }), 400);
  const index = await openWith(t, hostedReranker("jev", { env, fetch }));
  await index.put([
    { id: "a", markdown: "garden plant" },
    { id: "b", markdown: "garden" },
  ]);
  const { hits, reranked } = await index.find({ words: "garden" });
  assert.equal(hits.length, 2);
  assert.deepEqual(reranked, {
    by: "gateway/typesafe-ai/jev-1.16.0",
    error: "rerank_failed",
  });
});

it("ranks as without a reranker when the service fails, however deep it reads", async (t) => {
  // The long documents fill the usual candidates, so a short one turns up only in a deeper read.
  const documents = Array.from({ length: 24 }, (_, d) => ({
    id: `d${d}`,
    markdown: Array.from({ length: d < 12 ? 14 : 1 }, (_, i) =>
      d < 12
        ? `# Part ${i}\n\ngarden garden ${d} ${i}`
        : `# Part\n\n${"plant ".repeat(60)}garden ${d}`,
    ).join("\n\n"),
  }));
  const down: Reranker = Object.assign(
    async () => {
      throw new Error("down");
    },
    { documents: 20, passages: 4, hosted: { id: "scripted" } },
  );
  const failing = await openWith(t, down);
  const plain = await openWith(t);
  await failing.put(documents);
  await plain.put(documents);
  const query = { words: "garden", limit: 20 };
  const ranked = async (index: LocalIndex) =>
    (await index.find(query)).hits.map(({ provenance: _, ...hit }) => hit);
  assert.deepEqual(await ranked(failing), await ranked(plain));
});

it("stops the gateway request when the search is cancelled", async (t) => {
  const search = new AbortController();
  let requests = 0;
  let stopped = false;
  const fetch = ((_: string, init: RequestInit) => {
    requests++;
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        stopped = true;
        reject(init.signal?.reason);
      });
      search.abort();
    });
  }) as typeof globalThis.fetch;
  const index = await openWith(t, hostedReranker("jev", { env, fetch }));
  await index.put({ id: "a", markdown: "garden plant" });
  await assert.rejects(index.find({ words: "garden", signal: search.signal }), {
    code: "deadline_exceeded",
  });
  await setImmediate();
  assert.equal(stopped, true);
  assert.equal(requests, 1);
});
