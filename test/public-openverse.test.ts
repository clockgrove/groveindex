import assert from "node:assert/strict";
import test from "node:test";
import { openverseProvider } from "../src/public/openverse.ts";
import { PUBLIC_USER_AGENT, type PublicContext } from "../src/public/provider.ts";
import { fixture, type PublicServer, startPublicServer } from "./helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };
const IDS = [
  "55676eed-1763-4acc-abdc-522801083658",
  "2d803733-e55a-441f-8973-883b99cb9c80",
  "eef59e57-f606-4073-804b-15a531e4e362",
  "2f0fb5de-8c39-4776-adad-3cd8405084c3",
];
const CAPTION = "a recorded thumbnail";

async function withServer(
  run: (server: PublicServer) => Promise<void>,
  search: string = fixture("openverse/search.json"),
) {
  const server = await startPublicServer([
    { path: "/v1/images/", body: search },
    { method: "POST", path: "/v1/auth_tokens/token/", body: fixture("openverse/token.json") },
    ...IDS.map((id) => ({
      path: `/v1/images/${id}/thumb/`,
      contentType: "image/jpeg",
      body: CAPTION,
    })),
  ]);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

test("anonymous search maps results and sends no credentials", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GIDX_OPENVERSE_URL: server.base } });
    const found = await provider.search({ words: "stone bridge fog", limit: 40 }, ctx);
    assert.deepEqual(
      found.map((c) => [c.id, c.licence, c.licenceVersion]),
      [
        [IDS[0], "by-nd", "2.0"],
        [IDS[1], "by-nc-nd", "2.0"],
        [IDS[2], "by-nc-sa", "2.0"],
        [IDS[3], "by-nc-nd", "2.0"],
      ],
    );
    assert.equal(found[0]?.landing, "https://www.flickr.com/photos/91835791@N02/15950359993");
    assert.equal(found[0]?.creator, "ocdeluxe");
    assert.equal(
      found[0]?.attribution,
      '"Their view #hotwinterlight #essay #lastintheset" by ocdeluxe is licensed under CC BY-ND 2.0. To view a copy of this license, visit https://creativecommons.org/licenses/by-nd/2.0/.',
    );
    assert.equal(
      found[2]?.attribution,
      '"Bar Island (Bar Harbor, Maine)" by @CarShowShooter is licensed under CC BY-NC-SA 2.0. To view a copy of this license, visit https://creativecommons.org/licenses/by-nc-sa/2.0/.',
    );
    assert.equal(found[1]?.creator, "Philipp Zieger - www.philippzieger-photographie.de");
    assert.equal(found[1]?.licenceUrl, "https://creativecommons.org/licenses/by-nc-nd/2.0/");
    for (const [i, id] of IDS.entries()) {
      assert.equal(found[i]?.thumbnail, `${server.base}/v1/images/${id}/thumb/`);
    }

    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req?.headers.authorization, undefined);
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    const query = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(query.get("q"), "stone bridge fog");
    assert.equal(query.get("page_size"), "20");
    assert.equal(query.has("license"), false);
  });
});

test("an unrecognised licence and a missing attribution are normalised", async () => {
  // Derived variant: live replies carried neither an unrecognised licence nor a result without attribution.
  const reply = JSON.parse(fixture("openverse/search.json"));
  Object.assign(reply.results[3], { license: "gfdl" });
  delete reply.results[3].attribution;
  delete reply.results[3].license_url;
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GIDX_OPENVERSE_URL: server.base } });
    const found = await provider.search({ words: "stone bridge fog", limit: 40 }, ctx);
    assert.equal(found[3]?.licence, "unknown");
    assert.equal(found[3]?.licenceVersion, undefined);
    assert.equal(
      found[3]?.attribution,
      '"Dampfküche" by Philipp Zieger - www.philippzieger-photographie.de',
    );
    assert.equal(found[3]?.licenceUrl, undefined);
  }, JSON.stringify(reply));
});

test("credentials from the environment fetch one token and reuse it", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({
      env: {
        GIDX_OPENVERSE_URL: server.base,
        OPENVERSE_CLIENT_ID: "the-id",
        OPENVERSE_CLIENT_SECRET: "the-secret",
      },
    });
    const [first] = await provider.search({ words: "bridge", limit: 40 }, ctx);
    await provider.search({ words: "bridge", limit: 40 }, ctx);
    assert.ok(first);
    await provider.thumbnail(first, ctx);

    const tokens = server.requests.filter((r) => r.path.startsWith("/v1/auth_tokens/"));
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0]?.method, "POST");
    assert.equal(tokens[0]?.headers["content-type"], "application/x-www-form-urlencoded");
    const form = new URLSearchParams(tokens[0]?.body);
    assert.equal(form.get("grant_type"), "client_credentials");
    assert.equal(form.get("client_id"), "the-id");
    assert.equal(form.get("client_secret"), "the-secret");

    const others = server.requests.filter((r) => !r.path.startsWith("/v1/auth_tokens/"));
    assert.equal(others.length, 3);
    for (const r of others) assert.equal(r.headers.authorization, "Bearer recorded-token");
    assert.equal(new URL(others[0]?.path ?? "", server.base).searchParams.get("page_size"), "40");
  });
});

test("only one credential stays anonymous", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({
      env: { GIDX_OPENVERSE_URL: server.base, OPENVERSE_CLIENT_ID: "the-id" },
    });
    await provider.search({ words: "bridge", limit: 5 }, ctx);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]?.headers.authorization, undefined);
  });
});

test("licences become a license filter, unless unknown is asked for", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GIDX_OPENVERSE_URL: server.base } });
    await provider.search({ words: "x", limit: 5, licences: ["by", "cc0"] }, ctx);
    await provider.search({ words: "x", limit: 5, licences: ["unknown"] }, ctx);
    await provider.search({ words: "x", limit: 5, licences: ["by", "unknown"] }, ctx);
    const sent = server.requests.map((r) => new URL(r.path ?? "", server.base).searchParams);
    assert.equal(sent[0]?.get("license"), "by,cc0");
    assert.equal(sent[1]?.has("license"), false);
    // a server-side "by" would drop the results that normalise to "unknown"
    assert.equal(sent[2]?.has("license"), false);
  });
});

test("rules declare query-only caching and no hotlinking", () => {
  const provider = openverseProvider({ env: {} });
  assert.equal(provider.id, "openverse");
  assert.equal(provider.paid, false);
  assert.equal(provider.rules.cache, "query");
  assert.equal(provider.rules.hotlink, false);
});

test("thumbnail returns the preview bytes", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GIDX_OPENVERSE_URL: server.base } });
    const [first] = await provider.search({ words: "bridge", limit: 5 }, ctx);
    assert.ok(first);
    const bytes = await provider.thumbnail(first, ctx);
    assert.equal(new TextDecoder().decode(bytes), CAPTION);
    await assert.rejects(provider.thumbnail({ ...first, thumbnail: undefined }, ctx), {
      code: "invalid_input",
    });
  });
});

test("trailing slashes on the base URL are dropped, however many", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({
      env: { GIDX_OPENVERSE_URL: `${server.base}${"/".repeat(5000)}` },
    });
    const found = await provider.search({ words: "stone bridge fog", limit: 40 }, ctx);
    assert.equal(found.length, 4);
    assert.match(server.requests[0]?.path ?? "", /^\/v1\/images\/\?/);
  });
});
