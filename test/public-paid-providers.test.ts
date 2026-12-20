import assert from "node:assert/strict";
import test from "node:test";
import { braveProvider } from "../src/public/brave.ts";
import {
  PUBLIC_USER_AGENT,
  type PublicContext,
  type PublicProvider,
} from "../src/public/provider.ts";
import { searchPublic } from "../src/public/search.ts";
import { serpapiProvider } from "../src/public/serpapi.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { fixture, type PublicServer, startPublicServer } from "./helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };

async function withServer(run: (server: PublicServer) => Promise<void>) {
  const thumbs = [1, 2, 3].flatMap((n) =>
    ["brave", "serpapi"].map((v) => ({
      path: `/thumbs/${v}-${n}.jpg`,
      contentType: "image/jpeg",
      body: `${v} thumbnail ${n}`,
    })),
  );
  const server = await startPublicServer([
    { path: "/res/v1/images/search", body: fixture("brave/search.json") },
    { path: "/search.json", body: fixture("serpapi/search.json") },
    ...thumbs,
  ]);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

test("brave maps results with unknown licence and sends its key in the header only", async () => {
  await withServer(async (server) => {
    const provider = braveProvider({
      env: { GIDX_BRAVE_URL: server.base, BRAVE_SEARCH_API_KEY: "brave-key" },
    });
    const found = await provider.search({ words: "stone bridge fog", limit: 500 }, ctx);
    assert.equal(found.length, 3);
    for (const c of found) {
      assert.equal(c.licence, "unknown");
      assert.equal(c.licenceUrl, undefined);
      assert.equal(c.creator, undefined);
      assert.equal(c.description, undefined);
    }
    assert.equal(found[0]?.landing, "https://travel.example.org/articles/stone-bridge-fog");
    assert.equal(found[0]?.url, "https://travel.example.org/img/stone-bridge-fog.jpg");
    assert.equal(found[0]?.thumbnail, `${server.base}/thumbs/brave-1.jpg`);
    assert.equal(
      found[0]?.attribution,
      '"Old stone bridge in morning fog" from travel.example.org (https://travel.example.org/articles/stone-bridge-fog), found by Brave Search; licence unknown',
    );
    assert.match(found[2]?.attribution ?? "", /from photos\.example\.com \(/);
    assert.equal(new Set(found.map((c) => c.id)).size, 3);

    const req = server.requests[0];
    assert.equal(req?.headers["x-subscription-token"], "brave-key");
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    assert.equal(req?.headers.accept, "application/json");
    assert.ok(!req?.path.includes("brave-key"));
    const query = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(query.get("q"), "stone bridge fog");
    assert.equal(query.get("count"), "200");
    assert.equal(query.get("safesearch"), "strict");
  });
});

test("serpapi maps results with unknown licence and sends its key as api_key only", async () => {
  await withServer(async (server) => {
    const provider = serpapiProvider({
      env: { GIDX_SERPAPI_URL: server.base, SERPAPI_API_KEY: "serp-key" },
    });
    const found = await provider.search({ words: "stone bridge fog", limit: 2 }, ctx);
    assert.equal(found.length, 2);
    for (const c of found) {
      assert.equal(c.licence, "unknown");
      assert.equal(c.licenceUrl, undefined);
      assert.equal(c.description, undefined);
    }
    assert.equal(found[0]?.landing, "https://travel.example.org/articles/stone-bridge-fog");
    assert.equal(found[0]?.url, "https://travel.example.org/img/stone-bridge-fog.jpg");
    assert.equal(found[0]?.thumbnail, `${server.base}/thumbs/serpapi-1.jpg`);
    assert.equal(
      found[0]?.attribution,
      '"Stone bridge in the fog" from Example Travel (https://travel.example.org/articles/stone-bridge-fog), found by SerpApi Google Images; licence unknown',
    );
    assert.notEqual(found[0]?.id, found[1]?.id);

    const req = server.requests[0];
    assert.equal(req?.headers["x-subscription-token"], undefined);
    assert.equal(req?.headers.authorization, undefined);
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    const query = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(query.get("engine"), "google_images");
    assert.equal(query.get("q"), "stone bridge fog");
    assert.equal(query.get("api_key"), "serp-key");
    assert.equal(query.get("safe"), "active");
    assert.equal(query.has("no_cache"), false);
  });
});

test("both declare paid, keyed, and their rules", () => {
  const brave = braveProvider({ env: { BRAVE_SEARCH_API_KEY: "k" } });
  const serp = serpapiProvider({ env: {} });
  assert.equal(brave.paid, true);
  assert.deepEqual(brave.credential, { variable: "BRAVE_SEARCH_API_KEY", present: true });
  assert.equal(brave.rules.save, false);
  assert.equal(brave.rules.cache, "query");
  assert.equal(brave.rules.hotlink, false);
  assert.match(brave.rules.note, /stores nothing beyond the query/);
  assert.equal(serp.paid, true);
  assert.deepEqual(serp.credential, { variable: "SERPAPI_API_KEY", present: false });
  assert.equal(serp.rules.save, true);
  assert.equal(serp.rules.cache, "query");
  assert.equal(serp.rules.hotlink, false);
  assert.match(serp.rules.note, /licence/);
});

test("a missing key throws credential_missing before any request", async () => {
  await withServer(async (server) => {
    const cases: [PublicProvider, string][] = [
      [braveProvider({ env: { GIDX_BRAVE_URL: server.base } }), "BRAVE_SEARCH_API_KEY"],
      [serpapiProvider({ env: { GIDX_SERPAPI_URL: server.base } }), "SERPAPI_API_KEY"],
    ];
    for (const [provider, variable] of cases) {
      await assert.rejects(
        provider.search({ words: "bridge", limit: 5 }, ctx),
        (e: { code?: string; hint?: string }) =>
          e.code === "credential_missing" && (e.hint ?? "").includes(variable),
      );
    }
    assert.equal(server.requests.length, 0);
  });
});

test("licences without unknown find nothing and make no request", async () => {
  await withServer(async (server) => {
    const env = {
      GIDX_BRAVE_URL: server.base,
      GIDX_SERPAPI_URL: server.base,
      BRAVE_SEARCH_API_KEY: "a",
      SERPAPI_API_KEY: "b",
    };
    for (const provider of [braveProvider({ env }), serpapiProvider({ env })]) {
      assert.deepEqual(await provider.search({ words: "x", limit: 5, licences: ["by"] }, ctx), []);
      const some = await provider.search(
        { words: "x", limit: 5, licences: ["by", "unknown"] },
        ctx,
      );
      assert.equal(some.length, 3);
    }
    assert.equal(server.requests.length, 2);
  });
});

test("thumbnail fetches the preview with the User-Agent and no key", async () => {
  await withServer(async (server) => {
    const env = {
      GIDX_BRAVE_URL: server.base,
      GIDX_SERPAPI_URL: server.base,
      BRAVE_SEARCH_API_KEY: "brave-key",
      SERPAPI_API_KEY: "serp-key",
    };
    const brave = braveProvider({ env });
    const [first] = await brave.search({ words: "x", limit: 5 }, ctx);
    assert.ok(first);
    const bytes = await brave.thumbnail(first, ctx);
    assert.equal(new TextDecoder().decode(bytes), "brave thumbnail 1");
    const thumbRequest = server.requests.at(-1);
    assert.equal(thumbRequest?.path, "/thumbs/brave-1.jpg");
    assert.equal(thumbRequest?.headers["user-agent"], PUBLIC_USER_AGENT);
    assert.equal(thumbRequest?.headers["x-subscription-token"], undefined);
    await assert.rejects(brave.thumbnail({ ...first, thumbnail: undefined }, ctx), {
      code: "invalid_input",
    });
  });
});

test("searchPublic calls them only when named, counts them as paid, and plans on dry run", async () => {
  await withServer(async (server) => {
    const env = {
      GIDX_BRAVE_URL: server.base,
      GIDX_SERPAPI_URL: server.base,
      BRAVE_SEARCH_API_KEY: "brave-key",
      SERPAPI_API_KEY: "serp-key",
    };
    const providers = [braveProvider({ env }), serpapiProvider({ env })];
    const embedder = new ScriptedEmbedder();

    const plain = await searchPublic({ words: "stone bridge fog" }, { embedder, providers });
    assert.equal(plain.paidCalls, 0);
    assert.equal(plain.calls.length, 0);
    assert.equal(server.requests.length, 0);

    const dry = await searchPublic(
      { words: "stone bridge fog", providers: ["brave", "serpapi"], dryRun: true },
      { embedder, providers },
    );
    assert.deepEqual(
      dry.planned.map((p) => [p.provider, p.paid, p.search]),
      [
        ["brave", true, 1],
        ["serpapi", true, 1],
      ],
    );
    assert.ok(dry.plannedCalls >= 2);
    assert.equal(server.requests.length, 0);

    const named = await searchPublic(
      { words: "stone bridge fog", providers: ["brave", "serpapi"], limit: 3 },
      { embedder, providers },
    );
    assert.equal(named.hits.length, 3);
    assert.ok(named.calls.length >= 2);
    assert.equal(named.paidCalls, named.calls.length);
    assert.equal(named.paidCalls, server.requests.length);
    assert.ok(named.providers.every((p) => p.paid));
  });
});
