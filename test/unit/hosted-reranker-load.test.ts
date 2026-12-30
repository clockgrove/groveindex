import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { it } from "node:test";
import { hostedReranker } from "../../src/hosted/reranker.ts";

it("does not count the load of a route's package toward the time a reranker has", async (t) => {
  const now = performance.now.bind(performance);
  let loads = 0;
  const hooks = registerHooks({
    load(url, context, next) {
      // A disk that is slow to give the package, which is read once.
      if (url.includes("/@openrouter/sdk/") && loads++ === 0)
        t.mock.method(performance, "now", () => now() + 2_000);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const score = hostedReranker("openrouter/cohere/rerank-5-pro", {
    env: { OPENROUTER_API_KEY: "k" },
    timeoutMs: 1500,
    fetch: async () =>
      Response.json({
        model: "cohere/rerank-5-pro",
        results: [{ document: { text: "a" }, index: 0, relevance_score: 0.4 }],
      }),
  });
  assert.deepEqual(await score("q", ["a"]), [0.4]);
  assert.ok(loads > 0);
});
