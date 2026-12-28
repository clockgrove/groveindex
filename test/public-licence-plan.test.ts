import assert from "node:assert/strict";
import test from "node:test";
import { pexelsProvider } from "../src/public/pexels.ts";
import { searchPublic } from "../src/public/search.ts";
import { unsplashProvider } from "../src/public/unsplash.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startPublicServer } from "./helpers/public-server.ts";

test("site licence filters give the same planned and actual searches", async (t) => {
  const server = await startPublicServer([
    { path: "/v1/search", body: '{"photos":[]}' },
    { path: "/search/photos", body: '{"results":[]}' },
  ]);
  t.after(() => server.close());
  const options = {
    providers: [
      pexelsProvider({ baseUrl: server.base, env: { PEXELS_API_KEY: "k" } }),
      unsplashProvider({ baseUrl: server.base, env: { UNSPLASH_ACCESS_KEY: "k" } }),
    ],
    embedder: new ScriptedEmbedder(),
  };
  for (const { licences, counts, paths } of [
    { licences: ["cc0"], counts: [0, 0], paths: [] },
    { licences: ["cc0", "pexels"], counts: [1, 0], paths: ["/v1/search"] },
    { licences: ["cc0", "unsplash"], counts: [0, 1], paths: ["/search/photos"] },
  ] as const) {
    const query = { words: "blossom", providers: ["pexels", "unsplash"], licences: [...licences] };
    const before = server.requests.length;
    const dry = await searchPublic({ ...query, dryRun: true }, options);
    assert.equal(server.requests.length, before);
    assert.deepEqual(
      dry.planned.map((p) => p.search),
      counts,
    );
    const result = await searchPublic(query, options);
    assert.deepEqual(result.planned, dry.planned);
    assert.deepEqual(
      server.requests.slice(before).map((r) => r.path.split("?")[0]),
      paths,
    );
    assert.equal(result.calls.length, paths.length);
  }
});
