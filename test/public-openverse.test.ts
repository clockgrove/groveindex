import assert from "node:assert/strict";
import test from "node:test";
import { openverseProvider } from "../src/public/openverse.ts";
import { PUBLIC_USER_AGENT, type PublicContext } from "../src/public/provider.ts";
import { fixture, type PublicServer, startPublicServer } from "./helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };
const LANTERN = "3f2a9c1e-5b7d-4e8a-9a61-0c2d7e4f1a10";
const CAPTION = "a recorded thumbnail";

async function withServer(run: (server: PublicServer) => Promise<void>) {
  const server = await startPublicServer([
    { path: "/v1/images/", body: fixture("openverse/search.json") },
    { method: "POST", path: "/v1/auth_tokens/token/", body: fixture("openverse/token.json") },
    ...[
      LANTERN,
      "7d6b0e42-18c3-4f95-b2a7-6e9d3a5c8b21",
      "a91c5d07-42e6-4b38-8f10-d3b7e2a64c32",
      "c5e8f2a3-9d14-47b0-a6c9-1f3e7b8d2d43",
    ].map((id) => ({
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
    const found = await provider.search({ words: "red lantern", limit: 40 }, ctx);
    assert.deepEqual(
      found.map((c) => [c.id, c.licence, c.licenceVersion]),
      [
        [LANTERN, "by", "4.0"],
        ["7d6b0e42-18c3-4f95-b2a7-6e9d3a5c8b21", "cc0", "1.0"],
        ["a91c5d07-42e6-4b38-8f10-d3b7e2a64c32", "by-sa", "3.0"],
        ["c5e8f2a3-9d14-47b0-a6c9-1f3e7b8d2d43", "unknown", undefined],
      ],
    );
    assert.equal(found[0]?.landing, "https://photos.example.org/lantern-1");
    assert.equal(found[0]?.creator, "Mei Tanaka");
    assert.equal(
      found[0]?.attribution,
      '"Red lantern at dusk" by Mei Tanaka is licensed under CC BY 4.0. To view a copy of this license, visit https://creativecommons.org/licenses/by/4.0/.',
    );
    assert.equal(
      found[1]?.attribution,
      '"Stone bridge in fog" by Jonas Weber is licensed under CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/)',
    );
    assert.equal(found[3]?.attribution, '"Old stone bridge" by Pia Lindqvist');
    assert.equal(found[3]?.licenceUrl, undefined);
    assert.equal(found[0]?.thumbnail, `${server.base}/v1/images/${LANTERN}/thumb/`);

    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req?.headers.authorization, undefined);
    assert.equal(req?.headers["user-agent"], PUBLIC_USER_AGENT);
    const query = new URL(req?.path ?? "", server.base).searchParams;
    assert.equal(query.get("q"), "red lantern");
    assert.equal(query.get("page_size"), "20");
    assert.equal(query.has("license"), false);
  });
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
    const [first] = await provider.search({ words: "lantern", limit: 40 }, ctx);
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
    await provider.search({ words: "lantern", limit: 5 }, ctx);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]?.headers.authorization, undefined);
  });
});

test("licences become a license filter, without unknown", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GIDX_OPENVERSE_URL: server.base } });
    await provider.search({ words: "x", limit: 5, licences: ["by", "cc0"] }, ctx);
    await provider.search({ words: "x", limit: 5, licences: ["unknown"] }, ctx);
    const first = new URL(server.requests[0]?.path ?? "", server.base).searchParams;
    const second = new URL(server.requests[1]?.path ?? "", server.base).searchParams;
    assert.equal(first.get("license"), "by,cc0");
    assert.equal(second.has("license"), false);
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
    const [first] = await provider.search({ words: "lantern", limit: 5 }, ctx);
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
    const found = await provider.search({ words: "red lantern", limit: 40 }, ctx);
    assert.equal(found.length, 4);
    assert.match(server.requests[0]?.path ?? "", /^\/v1\/images\/\?/);
  });
});
