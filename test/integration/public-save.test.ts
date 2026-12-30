import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { encodeWav } from "@clockgrove/groveconvert/media";
import { folderSource } from "../../src/folder.ts";
import { publicProviders } from "../../src/public/providers.ts";
import type { PublicCandidate, PublicProvider } from "../../src/public/provider.ts";
import { savePublic } from "../../src/public/save.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { fixture, startPublicServer } from "../helpers/public-server.ts";

const routes = [
  { path: "/search/photos", body: fixture("unsplash/search.json") },
  { path: "/photos/eOLpJytrbsQ/download", body: '{"url":"x"}' },
  { path: "/photo-eOLpJytrbsQ", contentType: "image/jpeg", body: "unsplash-bytes" },
  {
    path: "/clip",
    contentType: "audio/wav",
    body: encodeWav({ samples: new Float32Array(160), sampleRate: 48000 }),
  },
  { path: "/poster", contentType: "image/jpeg", body: "poster-bytes" },
  { path: "/fallback", contentType: "application/octet-stream", body: "poster-bytes" },
  { path: "/movie", contentType: "video/mp4", body: "movie-bytes" },
  { path: "/sound.webm", contentType: "application/octet-stream", body: "webm-bytes" },
  { path: "/plain/pic", contentType: "image/png; charset=binary", body: "png-bytes" },
];

async function withSetup(
  run: (s: {
    server: Awaited<ReturnType<typeof startPublicServer>>;
    folder: string;
    providers: PublicProvider[];
  }) => Promise<void>,
  env: NodeJS.ProcessEnv = { UNSPLASH_ACCESS_KEY: "u-key" },
) {
  const server = await startPublicServer(routes);
  const folder = await tempDir("public-save");
  try {
    const providers = publicProviders({ env: { ...env, GROVEINDEX_UNSPLASH_URL: server.base } });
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
    const [first] = providers;
    assert.ok(first);
    const keepsNothing = { ...first, id: "keeps-nothing", rules: { ...first.rules, save: false } };
    const hit: PublicCandidate & { provider: string } = {
      provider: "keeps-nothing",
      id: "x",
      title: "t",
      url: `${server.base}/plain/pic`,
      landing: "https://example.test/l",
      licence: "unknown",
      attribution: "a",
    };
    await assert.rejects(savePublic(hit, { folder, providers: [...providers, keepsNothing] }), {
      code: "invalid_input",
    });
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

const licence: Pick<
  PublicCandidate,
  "landing" | "licence" | "licenceVersion" | "attribution" | "creator"
> = {
  landing: "https://example.test/l",
  licence: "by",
  licenceVersion: "4.0",
  attribution: "work by someone",
  creator: "Someone",
};

test("an audio hit saves its clip and the document carries its licence and media", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const saved = await savePublic(
      {
        provider: "openverse",
        id: "snd1",
        title: "t",
        url: `${server.base}/clip`,
        ...licence,
        media: "audio",
      },
      { folder, providers },
    );
    assert.equal(saved.id, "public/openverse/snd1.wav");
    const [doc] = await folderSource(folder).list();
    assert.equal(doc?.id, saved.id);
    assert.equal(doc?.fields?.media, "audio");
    assert.equal(doc?.fields?.licence, "by");
    assert.equal(doc?.fields?.licenceVersion, "4.0");
    assert.equal(doc?.fields?.attribution, licence.attribution);
    assert.equal(doc?.fields?.landing, licence.landing);
    assert.equal(doc?.fields?.creator, "Someone");
    assert.equal(doc?.fields?.mediaUrl, `${server.base}/clip`);
  });
});

test("an audio hit in a video container keeps its extension, so the folder decodes it", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const saved = await savePublic(
      {
        provider: "openverse",
        id: "snd2",
        title: "t",
        url: `${server.base}/sound.webm`,
        ...licence,
        media: "audio",
      },
      { folder, providers },
    );
    assert.equal(saved.id, "public/openverse/snd2.webm");
    const [doc] = await folderSource(folder).list();
    assert.notEqual(doc?.fields?.media, "image");
  });
});

test("a video hit saves its poster, never the video", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const saved = await savePublic(
      {
        provider: "openverse",
        id: "vid1",
        title: "t",
        url: `${server.base}/movie`,
        thumbnail: `${server.base}/poster`,
        ...licence,
        media: "video",
      },
      { folder, providers },
    );
    assert.equal(saved.id, "public/openverse/vid1.jpg");
    assert.deepEqual(
      server.requests.map((r) => r.path),
      ["/poster"],
    );
    const [doc] = await folderSource(folder).list();
    assert.equal(doc?.fields?.licence, "by");
    assert.equal(doc?.fields?.attribution, licence.attribution);
    assert.equal(doc?.fields?.media, "video");
    assert.equal(doc?.fields?.mediaUrl, `${server.base}/movie`);
    assert.equal(doc?.fields?.landing, licence.landing);
  });
});

test("a video hit without a poster is invalid_input and makes no request", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    await assert.rejects(
      savePublic(
        {
          provider: "openverse",
          id: "vid2",
          title: "t",
          url: `${server.base}/movie`,
          ...licence,
          media: "video",
        },
        { folder, providers },
      ),
      { code: "invalid_input", message: /no poster to save/ },
    );
    assert.equal(server.requests.length, 0);
  });
});

test("saved posters retain video provenance for fallback extensions and parent libraries", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    for (const [poster, ext] of [
      ["fallback", "img"],
      ["poster", "jpg"],
    ] as const) {
      const saved = await savePublic(
        {
          provider: "openverse",
          id: poster,
          title: "video",
          thumbnail: server.base + "/" + poster,
          ...licence,
          media: "video",
        },
        { folder: folder + "/library", providers },
      );
      assert.equal(saved.id, "public/openverse/" + poster + "." + ext);
    }
    const docs = await folderSource(folder).list();
    assert.deepEqual(
      docs.map((doc) => [doc.id, doc.fields?.media]),
      [
        ["library/public/openverse/fallback.img", "video"],
        ["library/public/openverse/poster.jpg", "video"],
      ],
    );
  });
});

test("savePublic marks custom posters with the saved filename", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const [first] = providers;
    assert.ok(first);
    await savePublic(
      {
        provider: "custom",
        id: "a",
        title: "video",
        thumbnail: server.base + "/poster",
        ...licence,
        media: "video",
      },
      { folder, providers: [{ ...first, id: "custom" }] },
    );
    const path = folder + "/public/custom/.a.jpg.public.json";
    assert.equal(JSON.parse(await readFile(path, "utf8")).gidxPoster, "a.jpg");
    const [doc] = await folderSource(folder).list();
    assert.equal(doc?.fields?.media, "video");
    assert.equal(doc?.sidecar?.gidxPoster, undefined);
  });
});

test("savePublic preserves video classification for CC0 posters with empty attribution", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    await savePublic(
      {
        provider: "openverse",
        id: "a",
        title: "video",
        thumbnail: server.base + "/poster",
        landing: licence.landing,
        licence: "cc0",
        attribution: "",
        media: "video",
      },
      { folder, providers },
    );
    const path = folder + "/public/openverse/.a.jpg.public.json";
    assert.equal(JSON.parse(await readFile(path, "utf8")).gidxPoster, "a.jpg");
    const leftOut: unknown[] = [];
    const [doc] = await folderSource(folder, { onLeftOut: (entry) => leftOut.push(entry) }).list();
    assert.equal(doc?.fields?.media, "video");
    assert.equal(doc?.fields?.attribution, "");
    assert.deepEqual(leftOut, []);
  });
});

test("missing and mismatched poster filenames both reject media for built-in providers", async () => {
  await withSetup(async ({ server, folder, providers }) => {
    const { fields } = await savePublic(
      {
        provider: "openverse",
        id: "a",
        title: "video",
        thumbnail: server.base + "/poster",
        ...licence,
        media: "video",
      },
      { folder, providers },
    );
    const path = folder + "/public/openverse/.a.jpg.public.json";
    for (const gidxPoster of [undefined, "b.jpg"]) {
      await writeFile(path, `${JSON.stringify({ ...fields, gidxPoster }, null, 2)}\n`);
      const leftOut: unknown[] = [];
      const [doc] = await folderSource(folder, {
        onLeftOut: (entry) => leftOut.push(entry),
      }).list();
      assert.equal(doc?.fields?.media, "image");
      assert.equal(doc?.sidecar?.gidxPoster, gidxPoster);
      assert.deepEqual(leftOut, [
        { id: "public/openverse/a.jpg", field: "media", reason: "reserved_field" },
      ]);
    }
  });
});

test("a save records its calls and its provenance as a search records its calls", async () => {
  await withSetup(async ({ server, folder }) => {
    const provider: PublicProvider = {
      ...publicProviders({ env: {} }).find((p) => p.id === "commons")!,
      id: "own",
    };
    delete provider.save;
    const hit = {
      provider: "own",
      id: "pic",
      licence: "cc0" as const,
      attribution: "",
      landing: `${server.base}/page?key=example&page=2`,
      url: `${server.base}/plain/pic?size=1&api_key=example`,
    };
    const saved = await savePublic(hit as Parameters<typeof savePublic>[0], {
      folder,
      providers: [provider],
    });
    assert.match(server.requests[0]!.path, /api_key=example/);
    assert.deepEqual(
      saved.calls.map(({ url }) => url),
      [`${server.base}/plain/pic?size=1`],
    );
    assert.equal(saved.fields.mediaUrl, `${server.base}/plain/pic?size=1`);
    assert.equal(saved.fields.landing, `${server.base}/page?page=2`);
    const sidecar = await readFile(`${folder}/public/own/.pic.png.public.json`, "utf8");
    assert.doesNotMatch(sidecar, /example/);
  });
});
