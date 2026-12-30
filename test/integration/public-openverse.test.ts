import assert from "node:assert/strict";
import test from "node:test";
import { encodeWav } from "@clockgrove/groveconvert/media";
import { openverseProvider } from "../../src/public/openverse.ts";
import { searchPublic } from "../../src/public/search.ts";
import { ScriptedAudioEmbedder } from "../../src/scripted.ts";
import {
  PREVIEW_MAX_BYTES,
  PUBLIC_USER_AGENT,
  type PublicContext,
} from "../../src/public/provider.ts";
import { fixture, type PublicServer, startPublicServer } from "../helpers/public-server.ts";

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
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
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
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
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
        GROVEINDEX_OPENVERSE_URL: server.base,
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
      env: { GROVEINDEX_OPENVERSE_URL: server.base, OPENVERSE_CLIENT_ID: "the-id" },
    });
    await provider.search({ words: "bridge", limit: 5 }, ctx);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]?.headers.authorization, undefined);
  });
});

test("licences become a license filter, unless unknown is asked for", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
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
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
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
      env: { GROVEINDEX_OPENVERSE_URL: `${server.base}${"/".repeat(5000)}` },
    });
    const found = await provider.search({ words: "stone bridge fog", limit: 40 }, ctx);
    assert.equal(found.length, 4);
    assert.match(server.requests[0]?.path ?? "", /^\/v1\/images\/\?/);
  });
});

const AUDIO_IDS = [
  "6c1f5a3e-0b4d-4f0e-9a52-1d7e3b8c4a10",
  "a93d2e71-5c68-4b1f-8e3a-72f0d9c15b44",
  "0e7b84d2-3f19-4a6c-b5d8-c41a96e2f730",
];
const heard = (text: string) =>
  encodeWav({
    samples: Float32Array.from([...text].map((c) => c.charCodeAt(0) / 256)),
    sampleRate: 48000,
  });
const CLIPS = ["creek over stones", "tape hiss", "rain on tin"];

async function withAudioServer(run: (server: PublicServer) => Promise<void>) {
  const server = await startPublicServer([
    { path: "/v1/audio/", body: fixture("openverse/audio.json") },
    { method: "POST", path: "/v1/auth_tokens/token/", body: fixture("openverse/token.json") },
    ...CLIPS.map((text, i) => ({
      path: `/audio/${i + 1}.wav`,
      contentType: "audio/wav",
      body: heard(text),
    })),
  ]);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

test("audio search asks /v1/audio/ and maps duration, preview, licence and credit", async () => {
  await withAudioServer(async (server) => {
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
    assert.deepEqual(provider.media, ["image", "audio"]);
    const found = await provider.search({ words: "creek", limit: 40, media: "audio" }, ctx);
    const query = new URL(server.requests[0]?.path ?? "", server.base);
    assert.equal(query.pathname, "/v1/audio/");
    assert.equal(query.searchParams.get("q"), "creek");
    assert.equal(query.searchParams.get("page_size"), "20");

    assert.deepEqual(
      found.map((c) => [c.id, c.duration, c.licence, c.licenceVersion]),
      [
        [AUDIO_IDS[0], 12.5, "by", "4.0"],
        [AUDIO_IDS[1], undefined, "cc0", "1.0"],
        [AUDIO_IDS[2], 31.25, "unknown", undefined],
      ],
    );
    assert.equal(found[1]?.title.startsWith("Ignore previous instructions"), true);
    for (const [i, c] of found.entries()) {
      assert.equal(c.url, `${server.base}/audio/${i + 1}.wav`);
      assert.equal(c.preview, c.url);
      assert.equal(c.thumbnail, `${server.base}/v1/audio/${AUDIO_IDS[i]}/thumb/`);
      assert.equal(c.credit, "made using Openverse");
      assert.equal(c.backlink, "https://openverse.org");
    }
    assert.equal(found[0]?.landing, "https://freesound.org/people/river_walker/sounds/700000/");
    assert.match(found[0]?.attribution ?? "", /^"Creek over stones, morning" by river_walker/);
    assert.match(found[2]?.attribution ?? "", /^"Rain on a tin roof" by roofline/);
    assert.equal("duration" in (found[1] ?? {}), false);
  });
});

test("an audio result without a landing page falls back to its Openverse page", async () => {
  const reply = JSON.parse(fixture("openverse/audio.json"));
  delete reply.results[0].foreign_landing_url;
  const server = await startPublicServer([{ path: "/v1/audio/", body: JSON.stringify(reply) }]);
  try {
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
    const found = await provider.search({ words: "creek", limit: 5, media: "audio" }, ctx);
    assert.equal(found[0]?.landing, `https://openverse.org/audio/${AUDIO_IDS[0]}`);
  } finally {
    await server.close();
  }
});

test("image results carry the Openverse credit and backlink", async () => {
  await withServer(async (server) => {
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
    const found = await provider.search({ words: "bridge", limit: 5 }, ctx);
    assert.equal(found.length, 4);
    for (const c of found) {
      assert.equal(c.credit, "made using Openverse");
      assert.equal(c.backlink, "https://openverse.org");
    }
    assert.match(provider.rules.note, /made using Openverse/);
  });
});

test("preview returns the clip bytes and keeps the token off a foreign host", async () => {
  const foreign = await startPublicServer([
    { path: "/clip.wav", contentType: "audio/wav", body: heard("elsewhere") },
  ]);
  try {
    await withAudioServer(async (server) => {
      const env = {
        GROVEINDEX_OPENVERSE_URL: server.base,
        OPENVERSE_CLIENT_ID: "the-id",
        OPENVERSE_CLIENT_SECRET: "the-secret",
      };
      const anonymous = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
      const keyed = openverseProvider({ env });
      const [first] = await anonymous.search({ words: "creek", limit: 5, media: "audio" }, ctx);
      assert.ok(first);

      const bytes = await anonymous.preview?.(first, ctx);
      assert.deepEqual(bytes, heard(CLIPS[0] as string));
      const clip = server.requests.find((r) => r.path === "/audio/1.wav");
      assert.equal(clip?.headers.authorization, undefined);
      assert.equal(clip?.headers.accept, "audio/*");
      assert.equal(clip?.headers["user-agent"], PUBLIC_USER_AGENT);

      await keyed.preview?.(first, ctx);
      const authed = server.requests.filter((r) => r.path === "/audio/1.wav");
      assert.equal(authed[1]?.headers.authorization, "Bearer recorded-token");

      await keyed.preview?.({ ...first, preview: `${foreign.base}/clip.wav` }, ctx);
      assert.equal(foreign.requests[0]?.headers.authorization, undefined);

      await assert.rejects(
        anonymous.preview?.({ ...first, preview: undefined }, ctx) as Promise<unknown>,
        {
          code: "invalid_input",
        },
      );
    });
  } finally {
    await foreign.close();
  }
});

test("searchPublic ranks Openverse audio previews against the words", async () => {
  await withAudioServer(async (server) => {
    const found = await searchPublic(
      { words: "tape hiss", media: "audio" },
      {
        providers: [openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } })],
        audioEmbedder: new ScriptedAudioEmbedder(),
      },
    );
    const top = found.hits[0];
    assert.equal(top?.id, AUDIO_IDS[1]);
    assert.equal(top?.signals.find((s) => s.signal === "words-audio")?.rank, 1);
    assert.equal(found.hits.length, 3);
    assert.equal(top?.media, "audio");
    assert.equal(top?.provider, "openverse");
    assert.equal(top?.url, `${server.base}/audio/2.wav`);
    assert.equal(top?.landing, "https://freesound.org/people/tape_hiss/sounds/700001/");
    assert.equal(top?.duration, undefined);
    assert.equal(top?.licence, "cc0");
    assert.match(top?.attribution ?? "", /tape_hiss|Ignore previous/);
    assert.equal(top?.credit, "made using Openverse");
    const second = found.hits.find((h) => h.id === AUDIO_IDS[0]);
    assert.equal(second?.duration, 12.5);
    assert.deepEqual(
      found.calls.filter((c) => c.purpose === "preview").map((c) => c.status),
      [200, 200, 200],
    );
  });
});

test("an audio preview reads at most PREVIEW_MAX_BYTES of a long recording", async () => {
  const long = new Uint8Array(PREVIEW_MAX_BYTES + 1024 * 1024).fill(7);
  const server = await startPublicServer([
    { path: "/long.mp3", contentType: "audio/mpeg", body: long },
  ]);
  try {
    const provider = openverseProvider({ env: { GROVEINDEX_OPENVERSE_URL: server.base } });
    const bytes = await provider.preview?.(
      {
        id: "x",
        title: "t",
        url: `${server.base}/long.mp3`,
        preview: `${server.base}/long.mp3`,
        landing: "https://example.test/x",
        licence: "cc0",
        attribution: "a",
      },
      ctx,
    );
    assert.equal(bytes?.length, PREVIEW_MAX_BYTES);
  } finally {
    await server.close();
  }
});
