import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { type HostedRerankerName, hostedReranker } from "../src/hosted/reranker.ts";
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

it("refuses an unknown name, a missing key, and a model without zero retention", () => {
  assert.throws(() => hostedReranker("other" as HostedRerankerName, { env }), {
    code: "invalid_input",
  });
  assert.throws(() => hostedReranker("jev", { env: {} }), { code: "credential_missing" });
  assert.throws(() => hostedReranker("voyage", { env }), { code: "invalid_input" });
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
