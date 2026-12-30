import assert from "node:assert/strict";
import test from "node:test";
import { pexelsProvider } from "../../src/public/pexels.ts";
import { pixabayProvider } from "../../src/public/pixabay.ts";
import {
  PUBLIC_USER_AGENT,
  type PublicContext,
  providerFetch,
  redactUrl,
} from "../../src/public/provider.ts";
import { searchPublic } from "../../src/public/search.ts";
import { unsplashProvider } from "../../src/public/unsplash.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { fixture, type PublicServer, startPublicServer } from "../helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };
const calls: string[] = [];
const trackingCtx: PublicContext = {
  fetch: (purpose, url, init) => {
    calls.push(purpose);
    return fetch(url, init);
  },
};

async function withServer(
  routes: Parameters<typeof startPublicServer>[0],
  run: (server: PublicServer) => Promise<void>,
) {
  const server = await startPublicServer(routes);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

const unsplashRoutes = [
  { path: "/search/photos", body: fixture("unsplash/search.json") },
  { path: "/photos/eOLpJytrbsQ/download", body: '{"url":"x"}' },
  { path: "/photo-eOLpJytrbsQ", contentType: "image/jpeg", body: "unsplash-thumb" },
];
const pexelsRoutes = [
  { path: "/v1/search", body: fixture("pexels/search.json") },
  {
    path: "/photos/2014422/pexels-photo-2014422.jpeg",
    contentType: "image/jpeg",
    body: "pexels-thumb",
  },
];
const pixabayRoutes = [
  { path: "/api/", body: fixture("pixabay/search.json") },
  { path: "/get/g95893_150.jpg", contentType: "image/jpeg", body: "pixabay-thumb" },
];

test("unsplash maps results, sends Client-ID and declares its rules", async () => {
  await withServer(unsplashRoutes, async (server) => {
    const env = { GROVEINDEX_UNSPLASH_URL: server.base, UNSPLASH_ACCESS_KEY: "u-key" };
    const p = unsplashProvider({ env });
    assert.deepEqual(p.credential, { variable: "UNSPLASH_ACCESS_KEY", present: true });
    assert.equal(p.paid, false);
    assert.deepEqual(p.rules.cache, "query");
    assert.equal(p.rules.hotlink, true);
    assert.equal(p.rules.save, true);
    const found = await p.search({ words: "coffee", limit: 50 }, ctx);
    assert.equal(found.length, 2);
    const [a, b] = found;
    assert.equal(a?.licence, "unsplash");
    assert.equal(a?.licenceUrl, "https://unsplash.com/license");
    assert.equal(a?.creator, "Jennifer Williams");
    assert.equal(a?.landing, "https://unsplash.com/photos/eOLpJytrbsQ");
    assert.equal(
      a?.attribution,
      "Photo by Jennifer Williams (https://unsplash.com/@jenwilliamsphoto?utm_source=groveindex&utm_medium=referral) on Unsplash (https://unsplash.com/?utm_source=groveindex&utm_medium=referral)",
    );
    assert.equal(a?.backlink, "https://unsplash.com/?utm_source=groveindex&utm_medium=referral");
    assert.equal(a?.description, "A man drinking a coffee.");
    assert.equal(a?.title, "man in black jacket drinking a coffee");
    assert.match(a?.downloadLocation ?? "", /\/photos\/eOLpJytrbsQ\/download\?ixid=/);
    assert.equal(b?.description, "white ceramic mug on table");

    const req = server.requests[0];
    assert.equal(req?.headers.authorization, "Client-ID u-key");
    assert.equal(req?.headers["accept-version"], "v1");
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    const q = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(q.get("query"), "coffee");
    assert.equal(q.get("per_page"), "30");
    assert.equal(q.has("client_id"), false);

    await p.thumbnail(a as NonNullable<typeof a>, ctx);
    assert.equal(server.requests[1]?.headers.authorization, undefined);
  });
});

test("unsplash save calls download_location with the key", async () => {
  await withServer(unsplashRoutes, async (server) => {
    const p = unsplashProvider({
      env: { GROVEINDEX_UNSPLASH_URL: server.base, UNSPLASH_ACCESS_KEY: "u-key" },
    });
    const [a] = await p.search({ words: "coffee", limit: 5 }, ctx);
    assert.ok(a);
    calls.length = 0;
    await p.save?.(a, trackingCtx);
    assert.deepEqual(calls, ["track"]);
    const req = server.requests.at(-1);
    assert.equal(req?.method, "GET");
    assert.match(req?.path ?? "", /^\/photos\/eOLpJytrbsQ\/download\?ixid=/);
    assert.equal(req?.headers.authorization, "Client-ID u-key");
    assert.equal(req?.headers["accept-version"], "v1");
    await assert.rejects(
      p.save?.({ ...a, downloadLocation: undefined }, ctx) ?? Promise.resolve(),
      {
        code: "invalid_input",
      },
    );
  });
});

test("pexels maps results and sends the key in Authorization only", async () => {
  await withServer(pexelsRoutes, async (server) => {
    const p = pexelsProvider({
      env: { GROVEINDEX_PEXELS_URL: server.base, PEXELS_API_KEY: "p-key" },
    });
    assert.deepEqual(p.credential, { variable: "PEXELS_API_KEY", present: true });
    assert.equal(p.paid, false);
    assert.equal(p.rules.cache, "query");
    assert.equal(p.rules.hotlink, true);
    assert.equal(p.rules.save, true);
    const found = await p.search({ words: "rocks", limit: 200 }, ctx);
    const a = found[0];
    assert.equal(found.length, 2);
    assert.equal(a?.id, "2014422");
    assert.equal(a?.licence, "pexels");
    assert.equal(a?.licenceUrl, "https://www.pexels.com/license/");
    assert.equal(a?.creator, "Joey Farina");
    assert.equal(
      a?.landing,
      "https://www.pexels.com/photo/brown-rocks-during-golden-hour-2014422/",
    );
    assert.equal(
      a?.attribution,
      "Photo by Joey Farina (https://www.pexels.com/@joey) on Pexels (https://www.pexels.com)",
    );
    assert.equal(a?.backlink, "https://www.pexels.com");
    assert.equal(a?.description, "Brown Rocks During Golden Hour");
    assert.equal(a?.title, "Brown Rocks During Golden Hour");
    assert.match(a?.thumbnail ?? "", /dpr=1&fit=crop&h=200&w=280$/);

    const req = server.requests[0];
    assert.equal(req?.headers.authorization, "p-key");
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    assert.doesNotMatch(req?.path ?? "", /p-key/);
    const q = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(q.get("query"), "rocks");
    assert.equal(q.get("per_page"), "80");
    const bytes = await p.thumbnail(a as NonNullable<typeof a>, ctx);
    assert.equal(new TextDecoder().decode(bytes), "pexels-thumb");
  });
});

test("pixabay maps results and sends the key as a query parameter", async () => {
  await withServer(pixabayRoutes, async (server) => {
    const p = pixabayProvider({
      env: { GROVEINDEX_PIXABAY_URL: server.base, PIXABAY_API_KEY: "x-key" },
    });
    assert.deepEqual(p.credential, { variable: "PIXABAY_API_KEY", present: true });
    assert.equal(p.paid, false);
    assert.deepEqual(p.rules.cache, { seconds: 86400 });
    assert.equal(p.rules.hotlink, false);
    assert.equal(p.rules.save, true);
    const found = await p.search({ words: "flower", limit: 1 }, ctx);
    assert.equal(found.length, 1);
    const a = found[0];
    assert.equal(a?.licence, "pixabay");
    assert.equal(a?.licenceUrl, "https://pixabay.com/service/license-summary/");
    assert.equal(a?.creator, "Josch13");
    assert.equal(a?.landing, "https://pixabay.com/photos/blossom-bloom-flower-195893/");
    assert.equal(
      a?.attribution,
      "Image by Josch13 from Pixabay (https://pixabay.com/photos/blossom-bloom-flower-195893/)",
    );
    assert.equal(a?.description, "blossom, bloom, flower");
    assert.equal(a?.title, "blossom, bloom, flower");
    assert.match(a?.url ?? "", /g95893_1280\.jpg$/);

    const req = server.requests[0];
    assert.equal(req?.headers.authorization, undefined);
    const q = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(q.get("key"), "x-key");
    assert.equal(q.get("q"), "flower");
    assert.equal(q.get("image_type"), "photo");
    assert.equal(q.get("per_page"), "3");
    const bytes = await p.thumbnail(a as NonNullable<typeof a>, ctx);
    assert.equal(new TextDecoder().decode(bytes), "pixabay-thumb");
  });
});

test("pixabay keeps a reply for 24 hours", async () => {
  await withServer(pixabayRoutes, async (server) => {
    let clock = 1_000_000;
    const p = pixabayProvider({
      env: { GROVEINDEX_PIXABAY_URL: server.base, PIXABAY_API_KEY: "x-key" },
      now: () => clock,
    });
    const request = { words: "flower", limit: 10 };
    assert.equal(p.plan?.(request), 1);
    const first = await p.search(request, ctx);
    assert.equal(p.plan?.(request), 0);
    clock += 86_400_000;
    const second = await p.search(request, ctx);
    assert.equal(server.requests.length, 1);
    assert.deepEqual(second, first);
    clock += 1000;
    assert.equal(p.plan?.(request), 1);
    await p.search(request, ctx);
    assert.equal(server.requests.length, 2);
    assert.equal(p.plan?.(request), 0);
  });
});

test("a missing key throws credential_missing before any request", async () => {
  await withServer([], async (server) => {
    const cases = [
      [unsplashProvider({ env: { GROVEINDEX_UNSPLASH_URL: server.base } }), "UNSPLASH_ACCESS_KEY"],
      [pexelsProvider({ env: { GROVEINDEX_PEXELS_URL: server.base } }), "PEXELS_API_KEY"],
      [pixabayProvider({ env: { GROVEINDEX_PIXABAY_URL: server.base } }), "PIXABAY_API_KEY"],
    ] as const;
    for (const [p, variable] of cases) {
      assert.deepEqual(p.credential, { variable, present: false });
      await assert.rejects(p.search({ words: "x", limit: 5 }, ctx), (e: unknown) => {
        const err = e as { code: string; hint?: string };
        assert.equal(err.code, "credential_missing");
        assert.match(err.hint ?? "", new RegExp(variable));
        return true;
      });
    }
    assert.equal(server.requests.length, 0);
  });
});

test("a licence filter that excludes the site licence makes no request", async () => {
  await withServer([], async (server) => {
    const key = { UNSPLASH_ACCESS_KEY: "k", PEXELS_API_KEY: "k", PIXABAY_API_KEY: "k" };
    const providers = [
      unsplashProvider({ env: { ...key, GROVEINDEX_UNSPLASH_URL: server.base } }),
      pexelsProvider({ env: { ...key, GROVEINDEX_PEXELS_URL: server.base } }),
      pixabayProvider({ env: { ...key, GROVEINDEX_PIXABAY_URL: server.base } }),
    ];
    for (const p of providers) {
      assert.deepEqual(await p.search({ words: "x", limit: 5, licences: ["cc0", "by"] }, ctx), []);
    }
    assert.equal(providers[2]?.plan?.({ words: "x", limit: 5, licences: ["cc0"] }), 0);
    assert.equal(server.requests.length, 0);
  });
});

test("a dry run asks the plan with the query's licences", async () => {
  await withServer(pixabayRoutes, async (server) => {
    const providers = [
      pixabayProvider({ env: { PIXABAY_API_KEY: "k", GROVEINDEX_PIXABAY_URL: server.base } }),
    ];
    const embedder = new ScriptedEmbedder();
    const excluded = await searchPublic(
      { words: "blossom", providers: ["pixabay"], licences: ["cc0"], dryRun: true },
      { embedder, providers },
    );
    assert.equal(excluded.planned[0]?.search, 0);
    const kept = await searchPublic(
      { words: "blossom", providers: ["pixabay"], licences: ["pixabay"], dryRun: true },
      { embedder, providers },
    );
    assert.equal(kept.planned[0]?.search, 1);
    assert.equal(server.requests.length, 0);
  });
});

test("an API key in the URL is never recorded or reported", async () => {
  await withServer(pixabayRoutes, async (server) => {
    const secret = "pixa-secret-key";
    const providers = [
      pixabayProvider({ env: { PIXABAY_API_KEY: secret, GROVEINDEX_PIXABAY_URL: server.base } }),
    ];
    const r = await searchPublic(
      { words: "blossom", providers: ["pixabay"], limit: 2 },
      { embedder: new ScriptedEmbedder(), providers },
    );
    assert.ok(r.calls.some((c) => c.purpose === "search"));
    assert.ok(server.requests.some((q) => q.path.includes(secret)));
    assert.equal(JSON.stringify(r).includes(secret), false);

    await assert.rejects(
      providerFetch(ctx, "search", `${server.base}/missing?q=x&key=${secret}&api_key=${secret}`),
      (e: Error & { details?: { url?: string } }) => {
        assert.equal(JSON.stringify(e.details).includes(secret), false);
        assert.equal(e.details?.url, `${server.base}/missing?q=x`);
        return true;
      },
    );
  });
  assert.equal(
    redactUrl("https://api.example.org/search.json?q=a&api_key=s"),
    "https://api.example.org/search.json?q=a",
  );
});
