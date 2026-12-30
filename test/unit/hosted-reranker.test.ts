import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { GroveIndexError } from "../../src/errors.ts";
import {
  HOSTED_RERANKERS,
  type HostedRerankerName,
  hostedReranker,
} from "../../src/hosted/reranker.ts";
import { LocalIndex } from "../../src/local.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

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
    await index.close();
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
  const score = hostedReranker("gateway/voyage/rerank-3", {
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
  assert.deepEqual(
    await hostedReranker("gateway/typesafe-ai/jev-1.16.0", { env, fetch })("q", ["a", "b"]),
    [0.1, 0.8],
  );
  // The gateway answers decisions at this version of its address, and at no older one.
  assert.equal(sent[0]?.url, "https://ai-gateway.vercel.sh/v4/ai/decision-model");
  assert.deepEqual(sent[0]?.body.providerOptions.gateway, {
    zeroDataRetention: true,
    disallowPromptTraining: true,
  });
});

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
    // The first call loads OpenRouter's package, which can take seconds on a slow disk.
    timeoutMs: 60_000,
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

it("sends a name that is not listed as it is, with zero retention unless told otherwise", async () => {
  const open = service<{ model: string; provider?: unknown }>(() => ({
    model: "acme/rank:free",
    results: [{ document: { text: "a" }, index: 0, relevance_score: 0.4 }],
    usage: { cost: 0.001 },
  }));
  const options = { env: { ...env, OPENROUTER_API_KEY: "k" }, fetch: open.fetch };
  const name = "openrouter/acme/rank:free";
  assert.deepEqual(await hostedReranker(name, options)("q", ["a"]), [0.4]);
  await hostedReranker(name, { ...options, retention: "provider-terms" })("q", ["a"]);
  assert.deepEqual(
    open.sent.map(({ body }) => [body.model, body.provider]),
    [
      ["acme/rank:free", { zdr: true }],
      ["acme/rank:free", {}],
    ],
  );

  const vercel = gateway(() => ({ ranking: [{ index: 0, relevanceScore: 0.4 }] }));
  await hostedReranker("gateway/acme/rank", { env, fetch: vercel.fetch })("q", ["a"]);
  assert.match(vercel.sent[0]?.url ?? "", /reranking-model$/);
  assert.deepEqual(vercel.sent[0]?.body.providerOptions.gateway, {
    zeroDataRetention: true,
    disallowPromptTraining: true,
  });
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

const cloudflareEnv = {
  CLOUDFLARE_API_TOKEN: "k",
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_GATEWAY_ID: "gw",
};

it("asks a Workers AI reranker by its path, with logging and cache off", async () => {
  // The documented reply: https://developers.cloudflare.com/workers-ai/models/bge-reranker-base/
  const { sent, fetch } = service(() => ({
    result: {
      response: [
        { id: 1, score: 0.9 },
        { id: 0, score: 0.1 },
      ],
      meta: { cost_metric_name_1: "input_tokens", cost_metric_value_1: 1024 },
    },
    success: true,
  }));
  const run = "https://api.cloudflare.com/client/v4/accounts/acct/ai/run";
  const usage: unknown[] = [];
  const model = "@cf/baai/bge-reranker-base";
  const score = hostedReranker(`cloudflare/${model}`, {
    env: cloudflareEnv,
    fetch,
    onUsage: (u) => usage.push(u),
  });
  assert.deepEqual(await score("q", ["a", ""]), [0.1, 0.9]);
  const { url, headers, body } = sent[0]!;
  assert.equal(url, `${run}/${model}`);
  assert.equal(headers.get("authorization"), "Bearer k");
  assert.equal(headers.get("cf-aig-gateway-id"), "gw");
  assert.equal(headers.get("cf-aig-collect-log"), "false");
  assert.equal(headers.get("cf-aig-skip-cache"), "true");
  assert.deepEqual(body, { query: "q", contexts: [{ text: "a" }, { text: "-" }], top_k: 2 });
  assert.deepEqual(usage, [{ model, count: 2, promptTokens: 1024 }]);
});

it("asks Jev on Cloudflare one question per passage, in requests that fit its context", async () => {
  // The documented reply (https://developers.cloudflare.com/ai/models/typesafe/jev/), as a run returns it.
  type Body = { model: string; input: { state: { passages: string[] }; questions: object } };
  const { sent, fetch } = service<Body>(({ input }) => ({
    result: {
      state: "Completed",
      result: {
        model: "jev-1.13.0",
        answers: Object.fromEntries(
          input.state.passages.map((text, i) => [
            `p${i}`,
            { type: "noul", noul: Number.parseInt(text, 10) / 100 },
          ]),
        ),
        usage: { input_tokens: 426, output_tokens: 73 },
      },
    },
    success: true,
  }));
  const usage: unknown[] = [];
  const score = hostedReranker("cloudflare/typesafe/jev", {
    env: cloudflareEnv,
    fetch,
    retention: "provider-terms",
    onUsage: (u) => usage.push(u),
  });
  assert.deepEqual(await score("q", ["0", "1"]), [0, 0.01]);
  assert.equal(sent[0]?.url, "https://api.cloudflare.com/client/v4/accounts/acct/ai/run");
  assert.equal(sent[0]?.headers.has("cf-aig-collect-log"), false);
  assert.deepEqual(sent[0]?.body, {
    model: "typesafe/jev",
    input: {
      state: { query: "q", passages: ["0", "1"] },
      questions: {
        p0: { type: "noul", instructions: "Does passages[0] contain the answer to the query?" },
        p1: { type: "noul", instructions: "Does passages[1] contain the answer to the query?" },
      },
    },
  });
  assert.deepEqual(usage, [{ model: "typesafe/jev", count: 2, promptTokens: 426 }]);

  const long = Array.from({ length: 80 }, (_, i) => `${i} ${"図書館の契約".repeat(90)}`);
  assert.deepEqual(
    await score("q", long),
    long.map((_, i) => i / 100),
  );
  const requests = sent.slice(1).map(({ body }) => body);
  assert.deepEqual(
    requests.flatMap(({ input }) => input.state.passages),
    long,
  );
  assert.ok(requests.every((body) => Buffer.byteLength(JSON.stringify(body)) <= 32_000));
});

it("sends a space for a hit without text, which Voyage refuses when empty", async () => {
  const { sent, fetch } = gateway(() => ({
    ranking: [
      { index: 0, relevanceScore: 0.9 },
      { index: 1, relevanceScore: 0.2 },
    ],
  }));
  const score = hostedReranker("gateway/voyage/rerank-3", {
    env,
    fetch,
    retention: "provider-terms",
  });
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

for (const name of [
  "gateway/typesafe-ai/jev-1.16.0",
  "openrouter/cohere/rerank-5-pro",
  "cloudflare/@cf/baai/bge-reranker-base",
] as const) {
  for (const [failure, status, headers, requests] of [
    ["keeps failing", 500, {}, 2],
    ["asks for a long wait", 429, { "retry-after": "30" }, 1],
  ] as const) {
    it(`gives up on ${name} soon when it ${failure}`, async (t) => {
      let sent = 0;
      const fetch: typeof globalThis.fetch = async () => {
        sent++;
        const error = { code: status, message: "down", type: "x" };
        return Response.json({ error }, { status, headers });
      };
      const keys = { ...env, ...cloudflareEnv, OPENROUTER_API_KEY: "k" };
      const index = await openWith(
        t,
        hostedReranker(name, { env: keys, fetch, timeoutMs: 60_000 }),
      );
      await index.put(["a", "b"].map((id) => ({ id, markdown: "garden plant" })));
      const start = performance.now();
      const { hits, reranked } = await index.find({ words: "garden" });
      // It would have waited for 30 seconds, or for each of its tries for 60.
      assert.ok(performance.now() - start < 20_000);
      assert.equal(hits.length, 2);
      assert.deepEqual(reranked, { by: name, error: "rerank_failed" });
      assert.equal(sent, requests);
    });
  }
}

it("scores every hosted reranker in the workflow, allowing retention only where it must", () => {
  const url = new URL("../../.github/workflows/reranker-bench.yml", import.meta.url);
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
  ["gateway/typesafe-ai/jev-1.16.0", { env }],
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

it("refuses a name that is not one, a missing key, and a model without zero retention", () => {
  for (const name of [
    "other",
    "gateway/rank",
    "cohere/acme/rank",
    "openrouter/acme/",
    "cloudflare/acme/rank",
    "cloudflare/@cf/acme/../rank",
  ]) {
    assert.throws(() => hostedReranker(name as HostedRerankerName, { env }), {
      code: "invalid_input",
    });
  }
  assert.throws(() => hostedReranker("gateway/typesafe-ai/jev-1.16.0", { env: {} }), {
    code: "credential_missing",
  });
  assert.throws(
    () => hostedReranker("gateway/typesafe-ai/jev-1.16.0", { env: { OPENROUTER_API_KEY: "k" } }),
    {
      code: "credential_missing",
    },
  );
  assert.throws(
    () =>
      hostedReranker("cloudflare/@cf/baai/bge-reranker-base", {
        env: { ...cloudflareEnv, CLOUDFLARE_GATEWAY_ID: "" },
      }),
    { code: "credential_missing", message: /CLOUDFLARE_GATEWAY_ID/ },
  );
  for (const name of [
    "gateway/voyage/rerank-3",
    "openrouter/mongodb/rerank-3",
    "cloudflare/typesafe/jev",
  ]) {
    assert.throws(
      () =>
        hostedReranker(name as HostedRerankerName, {
          env: { ...env, ...cloudflareEnv, OPENROUTER_API_KEY: "k" },
        }),
      (error: GroveIndexError) => error.details.option === "retention",
    );
  }
});

it("makes a document's best passage the hit", async (t) => {
  const read: string[] = [];
  const reranker = rerankerOf(
    async (_: string, texts: string[]) => {
      read.push(...texts);
      return texts.map((text) => Number(text.includes("needle")));
    },
    { passages: 4, headings: true, hosted: { id: "scripted" } },
  );
  const index = await openWith(t, reranker);
  const filler = "garden ".repeat(200);
  await index.put([
    { id: "a", markdown: `# One\n\n${filler}` },
    { id: "b", markdown: `# One\n\n${filler}\n\n# Two\n\ngarden **needle**` },
  ]);
  const { hits, reranked } = await index.find({ words: "garden" });
  assert.equal(hits[0]?.id, "b");
  assert.match(hits[0]?.text ?? "", /needle/);
  // It reads the title and headings, without the Markdown.
  assert.match(read.find((text) => text.includes("needle")) ?? "", /Two\s[^*]*needle$/);
  assert.deepEqual(hits[0]?.anchor, { section: ["Two"] });
  assert.deepEqual(reranked, { by: "scripted" });
  assert.deepEqual(
    hits.map((h) => h.id),
    ["b", "a"],
  );
});

it("asks a hosted reranker only where it can change the page, and never in keyword mode", async (t) => {
  let asked = 0;
  const reranker = rerankerOf(async (_, texts) => (asked++, texts.map((_, i) => i)), {
    documents: 4,
    hosted: { id: "scripted" },
  });
  const index = await openWith(t, reranker);
  await index.put(Array.from({ length: 8 }, (_, i) => ({ id: `d${i}`, markdown: `garden ${i}` })));
  const query = { words: "garden", limit: 2 };
  for (const [more, times] of [
    [{}, 1],
    [{ cursor: "2" }, 1],
    [{ cursor: "4" }, 0],
    [{ mode: "keyword" }, 0],
    [{ where: "id=d1" }, 0],
  ] as const) {
    asked = 0;
    const { hits, reranked } = await index.find({ ...query, ...more });
    assert.ok(hits.length > 0);
    assert.equal(asked, times, JSON.stringify(more));
    assert.equal(reranked !== undefined, times > 0);
  }
});

it("keeps the fused order and says so when the service fails", async (t) => {
  const { fetch } = gateway(() => ({ error: { message: "down", type: "x" } }), 400);
  const index = await openWith(t, hostedReranker("gateway/typesafe-ai/jev-1.16.0", { env, fetch }));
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
  const down = rerankerOf(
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
  const index = await openWith(t, hostedReranker("gateway/typesafe-ai/jev-1.16.0", { env, fetch }));
  await index.put(["a", "b"].map((id) => ({ id, markdown: "garden plant" })));
  await assert.rejects(index.find({ words: "garden", signal: search.signal }), {
    code: "deadline_exceeded",
  });
  await setImmediate();
  assert.equal(stopped, true);
  assert.equal(requests, 1);
});
