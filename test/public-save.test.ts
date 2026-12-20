import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { folderSource } from "../src/folder.ts";
import { publicProviders } from "../src/public/providers.ts";
import type { PublicCandidate, PublicProvider } from "../src/public/provider.ts";
import { savePublic } from "../src/public/save.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { fixture, startPublicServer } from "./helpers/public-server.ts";

const routes = [
  { path: "/search/photos", body: fixture("unsplash/search.json") },
  { path: "/photos/eOLpJytrbsQ/download", body: '{"url":"x"}' },
  { path: "/photo-eOLpJytrbsQ", contentType: "image/jpeg", body: "unsplash-bytes" },
  { path: "/plain/pic", contentType: "image/png; charset=binary", body: "png-bytes" },
];

async function withSetup(
  run: (s: {
    server: Awaited<ReturnType<typeof startPublicServer>>;
    folder: string;
    providers: PublicProvider[];
  }) => Promise<void>,
  env: NodeJS.ProcessEnv = { UNSPLASH_ACCESS_KEY: "u-key", BRAVE_SEARCH_API_KEY: "b-key" },
) {
  const server = await startPublicServer(routes);
  const folder = await tempDir("public-save");
  try {
    const providers = publicProviders({ env: { ...env, GIDX_UNSPLASH_URL: server.base } });
    await run({ server, folder, providers });
  } finally {
    await server.close();
    await cleanup(folder);
  }
}

test("saving an Unsplash hit tracks it, then downloads, and the folder lists its provenance", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const unsplash = providers.find((p) => p.id === "unsplash");
    assert.ok(unsplash);
    const [found] = await unsplash.search(
      { words: "coffee", limit: 5 },
      { fetch: (_p, url, init) => fetch(url, init) },
    );
    assert.ok(found);
    server.requests.length = 0;

    const saved = await savePublic({ ...found, provider: "unsplash" }, { folder, providers });

    assert.equal(saved.id, "public/unsplash/eOLpJytrbsQ.jpg");
    assert.deepEqual(
      saved.calls.map((c) => [c.purpose, c.status]),
      [
        ["track", 200],
        ["download", 200],
      ],
    );
    assert.match(server.requests[0]?.path ?? "", /^\/photos\/eOLpJytrbsQ\/download\?ixid=/);
    assert.equal(server.requests[0]?.headers.authorization, "Client-ID u-key");
    assert.match(server.requests[1]?.path ?? "", /^\/photo-eOLpJytrbsQ/);
    assert.equal(await readFile(saved.path, "utf8"), "unsplash-bytes");

    const docs = await folderSource(folder).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      [saved.id],
    );
    assert.equal(docs[0]?.fields?.provider, "unsplash");
    assert.equal(docs[0]?.fields?.licence, "unsplash");
    assert.equal(docs[0]?.fields?.licenceUrl, "https://unsplash.com/license");
    assert.equal(docs[0]?.fields?.landing, found.landing);
    assert.equal(docs[0]?.fields?.attribution, found.attribution);
    assert.equal(docs[0]?.fields?.creator, "Jennifer Williams");
    assert.equal(docs[0]?.fields?.description, undefined);
  });
});

test("a Creative Commons licence and its version travel with the file", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const hit: PublicCandidate & { provider: string } = {
      provider: "openverse",
      id: "ab/cd:1",
      title: "t",
      url: `${server.base}/plain/pic`,
      landing: "https://example.test/landing",
      licence: "by",
      licenceVersion: "4.0",
      licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "pic by someone",
    };
    const saved = await savePublic(hit, { folder, providers });
    assert.equal(saved.id, "public/openverse/ab_cd_1.png");
    const [doc] = await folderSource(folder).list();
    assert.equal(doc?.fields?.licence, "by");
    assert.equal(doc?.fields?.licenceVersion, "4.0");
    assert.equal(doc?.fields?.creator, undefined);
    assert.deepEqual(
      saved.calls.map((c) => c.purpose),
      ["download"],
    );
  });
});

test("a provider that keeps nothing beyond the query is refused without a request", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const hit: PublicCandidate & { provider: string } = {
      provider: "brave",
      id: "x",
      title: "t",
      url: `${server.base}/plain/pic`,
      landing: "https://example.test/l",
      licence: "unknown",
      attribution: "a",
    };
    await assert.rejects(savePublic(hit, { folder, providers }), { code: "invalid_input" });
    await assert.rejects(savePublic({ ...hit, provider: "nope" }, { folder, providers }), {
      code: "invalid_input",
    });
    assert.equal(server.requests.length, 0);
    assert.deepEqual(await folderSource(folder).list(), []);
  });
});

test("a keyed provider without its key is credential_missing before any request", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const hit: PublicCandidate & { provider: string } = {
      provider: "unsplash",
      id: "eOLpJytrbsQ",
      title: "t",
      url: `${server.base}/photo-eOLpJytrbsQ`,
      landing: "https://example.test/l",
      licence: "unsplash",
      attribution: "a",
      downloadLocation: `${server.base}/photos/eOLpJytrbsQ/download`,
    };
    await assert.rejects(savePublic(hit, { folder, providers }), {
      code: "credential_missing",
    });
    assert.equal(server.requests.length, 0);
  }, {});
});
