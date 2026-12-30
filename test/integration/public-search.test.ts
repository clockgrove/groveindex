import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { IndexHit } from "../../src/contract/find.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { RRF_K } from "../../src/find.ts";
import {
  PREVIEW_MAX_SECONDS,
  type PublicCandidate,
  type PublicHit,
  type PublicLicence,
  type PublicProvider,
  providerFetch,
} from "../../src/public/provider.ts";
import { fusePublic, searchPublic } from "../../src/public/search.ts";
import { encodeWav } from "@clockgrove/groveconvert/media";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { type PublicServer, type Route, startPublicServer } from "../helpers/public-server.ts";

interface Item {
  id: string;
  caption: string;
  licence?: PublicLicence;
  thumb404?: boolean;
}

const rules = { cache: "query", save: true, hotlink: false, note: "test" } as const;

function provider(
  id: string,
  base: string,
  paid = false,
  extra: Partial<PublicProvider> = {},
): PublicProvider {
  return {
    id,
    paid,
    ...extra,
    rules,
    async search(request, ctx) {
      const url = `${base}/${id}/search?q=${encodeURIComponent(request.words)}&n=${request.limit}`;
      const body = (await (await providerFetch(ctx, "search", url)).json()) as PublicCandidate[];
      return body;
    },
    async thumbnail(candidate, ctx) {
      const response = await providerFetch(ctx, "thumbnail", candidate.thumbnail as string);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

function routes(id: string, items: Item[], searchStatus = 200): Route[] {
  const list = items.map((it) => ({
    id: it.id,
    title: it.caption,
    thumbnail: `{{base}}/${id}/thumb/${it.id}`,
    landing: `https://example.test/${id}/${it.id}`,
    licence: it.licence ?? "by",
    attribution: `${it.caption} by someone`,
  }));
  return [
    { path: `/${id}/search`, status: searchStatus, body: JSON.stringify(list) },
    ...items.map(
      (it): Route => ({
        path: `/${id}/thumb/${it.id}`,
        status: it.thumb404 ? 404 : 200,
        contentType: "image/jpeg",
        body: it.caption,
      }),
    ),
  ];
}

const ALPHA: Item[] = [
  { id: "a1", caption: "red barn" },
  { id: "a2", caption: "blue sea" },
  { id: "a3", caption: "blue sea boat" },
  { id: "a4", caption: "green forest" },
];
const BETA: Item[] = [
  { id: "b1", caption: "yellow desert" },
  { id: "b2", caption: "blue sea wave" },
];

let server: PublicServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(extra: Route[] = [], alpha = ALPHA, beta = BETA) {
  server = await startPublicServer([
    ...routes("alpha", alpha),
    ...routes("beta", beta),
    ...routes("gamma", [{ id: "g1", caption: "blue sea gull" }]),
    ...extra,
  ]);
  const providers = [
    provider("alpha", server.base),
    provider("beta", server.base),
    provider("gamma", server.base, true),
  ];
  return { server, providers, embedder: new ScriptedEmbedder() };
}

const rejects = (p: Promise<unknown>) =>
  assert.rejects(p, (e) => e instanceof GroveIndexError && e.code === "invalid_input" && !!e.hint);

describe("searchPublic", () => {
  it("refuses a paid embedder before any request unless embedQuery is set", async () => {
    const { providers } = await setup();
    const sent: string[] = [];
    const scripted = new ScriptedEmbedder();
    const paid = Object.assign(Object.create(scripted) as ScriptedEmbedder, {
      paid: true,
      embedTexts: async (texts: string[]) => {
        sent.push(...texts);
        return scripted.embedTexts(texts);
      },
      embedImages: async (images: Uint8Array[]) => {
        sent.push(`${images.length} images`);
        return scripted.embedImages(images);
      },
    });
    const calls: string[] = [];
    const counted = providers.map((p) => ({
      ...p,
      search: (
        req: Parameters<PublicProvider["search"]>[0],
        ctx: Parameters<PublicProvider["search"]>[1],
      ) => {
        calls.push(p.id);
        return p.search(req, ctx);
      },
    }));
    const q = {
      words: "blue sea",
      providers: ["alpha"],
      like: { image: Buffer.from("green forest").toString("base64") },
    };
    await rejects(searchPublic(q, { embedder: paid, providers: counted }));
    assert.equal(calls.length, 0);
    assert.equal(sent.length, 0);

    const r = await searchPublic(
      { ...q, embedQuery: true },
      { embedder: paid, providers: counted },
    );
    assert.deepEqual(calls, ["alpha"]);
    assert.ok(sent.includes("blue sea"));
    assert.ok(r.hits.length > 0);
  });

  it("ranks by the words against the thumbnails and fuses with the provider order", async () => {
    const { providers, embedder } = await setup();
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha"] },
      { embedder, providers },
    );
    assert.equal(r.hits[0]?.id, "a2");
    const top = r.hits[0] as PublicHit;
    assert.equal(top.provider, "alpha");
    assert.equal(top.landing, "https://example.test/alpha/a2");
    assert.equal(top.licence, "by");
    assert.equal(top.attribution, "blue sea by someone");
    assert.deepEqual(
      top.signals.map((s) => [s.signal, s.rank]),
      [
        ["provider", 2],
        ["words-image", 1],
      ],
    );
    assert.equal(top.score, 1 / (RRF_K + 2) + 1 / (RRF_K + 1));
    assert.deepEqual(
      r.hits.map((h) => h.rank),
      [1, 2, 3, 4],
    );
    for (const h of r.hits) {
      assert.equal("vector" in h, false);
      assert.equal("bytes" in h, false);
    }
    assert.deepEqual(r.providers, [{ id: "alpha", paid: false, rules }]);
  });

  it("an example only re-ranks and never changes what the words found", async () => {
    const { server, providers, embedder } = await setup();
    const q = { words: "blue sea", providers: ["alpha", "beta"], limit: 10 };
    const plain = await searchPublic(q, { embedder, providers });
    const withExample = await searchPublic(
      { ...q, like: { image: Buffer.from("green forest").toString("base64") } },
      { embedder, providers },
    );
    assert.deepEqual(withExample.hits.map((h) => h.id).sort(), plain.hits.map((h) => h.id).sort());
    assert.notDeepEqual(
      withExample.hits.map((h) => h.id),
      plain.hits.map((h) => h.id),
    );
    const rankOf = (hits: PublicHit[]) => hits.findIndex((h) => h.id === "a4");
    assert.ok(rankOf(withExample.hits) < rankOf(plain.hits));
    assert.ok(withExample.hits.every((h) => h.signals.some((s) => s.signal === "example")));
    for (const req of server.requests.filter((x) => x.path.includes("/search"))) {
      assert.equal(new URL(req.path, "http://x").searchParams.get("q"), "blue sea");
    }
  });

  it("requires words and makes no request without them", async () => {
    const { server, providers, embedder } = await setup();
    for (const words of ["", "   "]) {
      await rejects(searchPublic({ words, like: { vector: [1, 0] } }, { embedder, providers }));
    }
    assert.equal(server.requests.length, 0);
  });

  it("rejects an embedder that takes no images and makes no request", async () => {
    const { server, providers } = await setup();
    const textOnly = new ScriptedEmbedder();
    const embedder = {
      id: "text-only",
      revision: textOnly.revision,
      dimension: textOnly.dimension,
      embedTexts: (t: string[]) => textOnly.embedTexts(t),
    };
    await rejects(searchPublic({ words: "red fox" }, { embedder, providers }));
    assert.equal(server.requests.length, 0);
  });

  it("records every request, survives a failing provider and a missing thumbnail", async () => {
    const beta = BETA.map((b) => (b.id === "b2" ? { ...b, thumb404: true } : b));
    const { server, providers, embedder } = await setup([], ALPHA, beta);
    const r = await searchPublic({ words: "blue sea" }, { embedder, providers });
    const alphaCalls = r.calls.filter((c) => c.provider === "alpha");
    assert.equal(alphaCalls[0]?.purpose, "search");
    assert.equal(alphaCalls[0]?.url, `${server.base}/alpha/search?q=blue%20sea&n=20`);
    assert.equal(alphaCalls.length, 5);
    assert.ok(alphaCalls.every((c) => c.status === 200));
    const b2 = r.hits.find((h) => h.id === "b2");
    assert.deepEqual(
      b2?.signals.map((s) => s.signal),
      ["provider"],
    );
    assert.equal(r.calls.find((c) => c.url.endsWith("/beta/thumb/b2"))?.status, 404);
  });

  it("a thumbnail the image model cannot read keeps its provider rank and fails nothing else", async () => {
    const { providers } = await setup();
    // like an image model whose decoder rejects one thumbnail, and with it the whole batch
    const embedder = new (class extends ScriptedEmbedder {
      override async embedImages(images: Uint8Array[]) {
        if (images.some((b) => Buffer.from(b).toString("utf8") === "yellow desert")) {
          throw new Error("unsupported image format");
        }
        return super.embedImages(images);
      }
    })();
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha", "beta"] },
      { embedder, providers },
    );
    assert.equal(r.hits.length, 6);
    const b1 = r.hits.find((h) => h.id === "b1");
    assert.deepEqual(
      b1?.signals.map((s) => s.signal),
      ["provider"],
    );
    for (const h of r.hits.filter((x) => x.id !== "b1")) {
      assert.ok(
        h.signals.some((s) => s.signal === "words-image"),
        h.id,
      );
    }
    const call = r.calls.find((c) => c.url.endsWith("/beta/thumb/b1"));
    assert.equal(call?.status, 200);
    assert.equal(call?.error, "unsupported image format");
  });

  it("a provider whose search fails contributes nothing and the others still answer", async () => {
    server = await startPublicServer([...routes("alpha", ALPHA, 500), ...routes("beta", BETA)]);
    const providers = [provider("alpha", server.base), provider("beta", server.base)];
    const r2 = await searchPublic(
      { words: "blue sea" },
      { embedder: new ScriptedEmbedder(), providers },
    );
    assert.equal(r2.calls.find((c) => c.provider === "alpha")?.status, 500);
    assert.deepEqual(
      r2.hits.map((h) => h.provider),
      ["beta", "beta"],
    );
  });

  it("keeps the error of a provider whose 2xx reply still fails, apart from no matches", async () => {
    server = await startPublicServer([
      { path: "/alpha/search", body: "<html>not json</html>" },
      ...routes("beta", BETA),
    ]);
    const providers = [provider("alpha", server.base), provider("beta", server.base)];
    const r = await searchPublic(
      { words: "blue sea" },
      { embedder: new ScriptedEmbedder(), providers },
    );
    const alpha = r.calls.filter((c) => c.provider === "alpha");
    assert.equal(alpha.length, 1);
    assert.equal(alpha[0]?.status, 200);
    assert.match(alpha[0]?.error ?? "", /JSON/);
    const failed = r.calls.find((c) => c.url.endsWith("/beta/thumb/b1"));
    assert.equal(failed?.error, undefined);
  });

  it("keeps the error of a thumbnail whose 2xx reply fails while its body is read", async () => {
    server = await startPublicServer(routes("alpha", ALPHA));
    const failing: PublicProvider = {
      ...provider("alpha", server.base),
      async thumbnail(candidate, ctx) {
        await providerFetch(ctx, "thumbnail", candidate.thumbnail as string);
        throw new Error("body read timed out");
      },
    };
    const r = await searchPublic(
      { words: "blue sea" },
      { embedder: new ScriptedEmbedder(), providers: [failing] },
    );
    const thumbs = r.calls.filter((c) => c.purpose === "thumbnail");
    assert.ok(thumbs.length > 0);
    assert.ok(thumbs.every((c) => c.status === 200 && c.error === "body read timed out"));
  });

  it("calls a paid provider only when named and rejects an unknown id", async () => {
    const { server, providers, embedder } = await setup();
    const r = await searchPublic({ words: "blue sea" }, { embedder, providers });
    assert.ok(!server.requests.some((x) => x.path.startsWith("/gamma")));
    assert.deepEqual(
      r.providers.map((p) => p.id),
      ["alpha", "beta"],
    );
    const named = await searchPublic(
      { words: "blue sea", providers: ["gamma"] },
      { embedder, providers },
    );
    assert.deepEqual(
      named.hits.map((h) => h.provider),
      ["gamma"],
    );
    assert.ok(server.requests.some((x) => x.path.startsWith("/gamma/search")));
    await assert.rejects(
      searchPublic({ words: "x", providers: ["nope"] }, { embedder, providers }),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "invalid_input" &&
        (e.details.known as string[]).join() === "alpha,beta,gamma",
    );
  });

  it("does not call a keyed or a paid provider unless named", async () => {
    const { server, embedder } = await setup();
    const providers = [
      provider("alpha", server.base),
      provider("beta", server.base, false, { credential: { variable: "BETA_KEY", present: true } }),
      provider("gamma", server.base, true),
    ];
    const r = await searchPublic({ words: "blue sea" }, { embedder, providers });
    assert.deepEqual(
      r.providers.map((p) => p.id),
      ["alpha"],
    );
    assert.ok(!server.requests.some((x) => /^\/(beta|gamma)/.test(x.path)));
  });

  it("throws credential_missing for a named keyed provider without its key, before any request", async () => {
    const { server, embedder } = await setup();
    const providers = [
      provider("alpha", server.base),
      provider("beta", server.base, false, {
        credential: { variable: "BETA_KEY", present: false },
      }),
    ];
    await assert.rejects(
      searchPublic({ words: "blue sea", providers: ["alpha", "beta"] }, { embedder, providers }),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "credential_missing" &&
        !!e.hint?.includes("BETA_KEY") &&
        e.details.keyEnv === "BETA_KEY",
    );
    assert.equal(server.requests.length, 0);
  });

  it("counts the calls of a named paid provider and not the unpaid ones", async () => {
    const { server, providers, embedder } = await setup();
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha", "gamma"] },
      { embedder, providers },
    );
    const gamma = r.calls.filter((c) => c.provider === "gamma").length;
    assert.ok(gamma > 0 && r.calls.length > gamma);
    assert.equal(r.paidCalls, gamma);
    assert.equal(server.requests.filter((x) => x.path.startsWith("/gamma")).length, gamma);
    const unpaid = await searchPublic(
      { words: "blue sea", providers: ["alpha"] },
      { embedder, providers },
    );
    assert.equal(unpaid.paidCalls, 0);
  });

  it("a dry run reports the planned calls and makes no request and no embedding", async () => {
    const { server, providers } = await setup();
    let embeds = 0;
    const scripted = new ScriptedEmbedder();
    const embedder = {
      id: scripted.id,
      revision: scripted.revision,
      dimension: scripted.dimension,
      embedTexts: (t: string[]) => {
        embeds++;
        return scripted.embedTexts(t);
      },
      embedImages: (i: Uint8Array[]) => {
        embeds++;
        return scripted.embedImages(i);
      },
    };
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha", "gamma"], limit: 3, dryRun: true },
      { embedder, providers },
    );
    assert.equal(r.dryRun, true);
    assert.deepEqual([r.hits, r.calls, r.paidCalls], [[], [], 0]);
    assert.deepEqual(r.planned, [
      { provider: "alpha", paid: false, search: 1, thumbnails: 6, previews: 0 },
      { provider: "gamma", paid: true, search: 1, thumbnails: 6, previews: 0 },
    ]);
    assert.equal(r.plannedCalls, 14);
    assert.equal(server.requests.length, 0);
    assert.equal(embeds, 0);
  });

  it("plans the requests a provider reports, 0 when a cached reply answers", async () => {
    const { server, embedder } = await setup();
    const providers = [provider("alpha", server.base, false, { plan: () => 0 })];
    const r = await searchPublic({ words: "blue sea", dryRun: true }, { embedder, providers });
    assert.equal(r.planned[0]?.search, 0);
    assert.equal(r.planned[0]?.thumbnails, 20);
  });

  it("filters by licence and keeps unknown only when listed", async () => {
    const items: Item[] = [
      { id: "a1", caption: "blue sea", licence: "cc0" },
      { id: "a2", caption: "blue sea boat", licence: "unknown" },
      { id: "a3", caption: "blue sea sky", licence: "by" },
    ];
    const { providers, embedder } = await setup([], items);
    const base = { words: "blue sea", providers: ["alpha"] };
    const cc0 = await searchPublic({ ...base, licences: ["cc0"] }, { embedder, providers });
    assert.deepEqual(
      cc0.hits.map((h) => h.id),
      ["a1"],
    );
    const withUnknown = await searchPublic(
      { ...base, licences: ["cc0", "unknown"] },
      { embedder, providers },
    );
    assert.deepEqual(withUnknown.hits.map((h) => h.id).sort(), ["a1", "a2"]);
    const all = await searchPublic(base, { embedder, providers });
    assert.equal(all.hits.find((h) => h.id === "a2")?.licence, "unknown");
    await rejects(
      searchPublic({ ...base, licences: ["gpl" as PublicLicence] }, { embedder, providers }),
    );
  });

  it("cuts to the limit and asks providers for min(2*limit, 20)", async () => {
    const { server, providers, embedder } = await setup();
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha"], limit: 2 },
      { embedder, providers },
    );
    assert.equal(r.hits.length, 2);
    assert.ok(
      server.requests.some((x) => x.path.includes("/alpha/search") && x.path.endsWith("&n=4")),
    );
    await searchPublic(
      { words: "blue sea", providers: ["beta"], limit: 50 },
      { embedder, providers },
    );
    assert.ok(
      server.requests.some((x) => x.path.includes("/beta/search") && x.path.endsWith("&n=20")),
    );
    const none = await searchPublic({ words: "blue", limit: 0 }, { embedder, providers });
    assert.deepEqual([none.hits, none.calls], [[], []]);
    await rejects(searchPublic({ words: "blue", limit: -1 }, { embedder, providers }));
  });
});

describe("fusePublic", () => {
  it("interleaves two lists by RRF, keeping each hit whole", () => {
    const idx = (id: string) => ({ id }) as unknown as IndexHit;
    const pub = (id: string) => ({ id }) as unknown as PublicHit;
    const fused = fusePublic([idx("i1"), idx("i2")], [pub("p1"), pub("p2")]);
    assert.deepEqual(
      fused.map((f) => [f.source, f.rank, f.score, f.hit.id]),
      [
        ["index", 1, 1 / (RRF_K + 1), "i1"],
        ["public", 2, 1 / (RRF_K + 1), "p1"],
        ["index", 3, 1 / (RRF_K + 2), "i2"],
        ["public", 4, 1 / (RRF_K + 2), "p2"],
      ],
    );
    assert.equal(fusePublic([idx("i1")], [pub("p1")], 1).length, 1);
  });
});

const wavSaying = (text: string) =>
  encodeWav({
    samples: Float32Array.from([...text].map((c) => c.charCodeAt(0) / 256)),
    sampleRate: 48000,
  });

interface Work {
  id: string;
  title: string;
  description?: string;
  /** What the preview clip or the poster shows. */
  shows?: string;
  duration?: number;
}

function mediaProvider(
  id: string,
  base: string,
  media: PublicProvider["media"],
  extra: Partial<PublicProvider> = {},
): PublicProvider {
  return {
    ...provider(id, base),
    media,
    async preview(candidate, ctx) {
      const response = await providerFetch(ctx, "preview", candidate.preview as string);
      return new Uint8Array(await response.arrayBuffer());
    },
    ...extra,
  };
}

function mediaRoutes(id: string, works: Work[], clip: (text: string) => Uint8Array): Route[] {
  const list = works.map((w) => ({
    id: w.id,
    title: w.title,
    ...(w.description ? { description: w.description } : {}),
    ...(w.duration ? { duration: w.duration } : {}),
    ...(w.shows === undefined
      ? {}
      : { preview: `{{base}}/${id}/clip/${w.id}`, thumbnail: `{{base}}/${id}/poster/${w.id}` }),
    url: `https://example.test/${id}/${w.id}.file`,
    landing: `https://example.test/${id}/${w.id}`,
    licence: "by",
    attribution: `${w.title} by someone`,
  }));
  return [
    { path: `/${id}/search`, body: JSON.stringify(list) },
    ...works.flatMap((w): Route[] =>
      w.shows === undefined
        ? []
        : [
            { path: `/${id}/clip/${w.id}`, contentType: "audio/wav", body: clip(w.shows) },
            { path: `/${id}/poster/${w.id}`, contentType: "image/jpeg", body: w.shows },
          ],
    ),
  ];
}

const SOUNDS: Work[] = [
  { id: "s1", title: "city", shows: "city traffic", duration: 12 },
  { id: "s2", title: "sea", shows: "ocean waves", duration: 30 },
  { id: "s3", title: "birds", shows: "morning birds", duration: 8 },
];

describe("searchPublic media", () => {
  it("defaults to image and marks each hit with its media", async () => {
    const { providers, embedder } = await setup();
    const r = await searchPublic(
      { words: "blue sea", providers: ["alpha"] },
      { embedder, providers },
    );
    assert.ok(r.hits.length > 0);
    assert.ok(r.hits.every((h) => h.media === "image"));
  });

  it("ranks audio previews by the words in the audio-text space and by an audio example", async () => {
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, wavSaying));
    const providers = [mediaProvider("snd", server.base, ["audio"])];
    const audioEmbedder = new ScriptedAudioEmbedder();
    const q = { words: "ocean waves", media: "audio" as const };
    const r = await searchPublic(q, { audioEmbedder, providers });
    const top = r.hits.find((h) => h.id === "s2") as PublicHit;
    assert.deepEqual(
      top.signals.map((s) => s.signal),
      ["provider", "words-audio"],
    );
    assert.equal(top.signals[1]?.rank, 1);
    assert.equal(top.media, "audio");
    assert.equal(top.duration, 30);
    assert.equal(top.preview, `${server.base}/snd/clip/s2`);
    assert.equal(top.url, "https://example.test/snd/s2.file");
    assert.equal(top.licence, "by");
    assert.equal(top.attribution, "sea by someone");
    assert.deepEqual(r.calls.map((c) => c.purpose).sort(), [
      "preview",
      "preview",
      "preview",
      "search",
    ]);
    assert.equal(
      r.calls.some((c) => c.purpose === "thumbnail"),
      false,
    );

    const example = Buffer.from(wavSaying("city traffic")).toString("base64");
    const withExample = await searchPublic(
      { ...q, like: { audio: example } },
      { audioEmbedder, providers },
    );
    assert.ok(withExample.hits.every((h) => h.signals.some((s) => s.signal === "example")));
    assert.equal(
      withExample.hits.find((h) => h.id === "s1")?.signals.find((s) => s.signal === "example")
        ?.rank,
      1,
    );
  });

  it("embeds at most PREVIEW_MAX_SECONDS of a long preview", async () => {
    const long = (text: string) => {
      const samples = new Float32Array((PREVIEW_MAX_SECONDS + 15) * 48000);
      samples.set([...text].map((c) => c.charCodeAt(0) / 256));
      return encodeWav({ samples, sampleRate: 48000 });
    };
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, long));
    const providers = [mediaProvider("snd", server.base, ["audio"])];
    const audioEmbedder = new ScriptedAudioEmbedder();
    const seen: number[] = [];
    const embedAudio = audioEmbedder.embedAudio.bind(audioEmbedder);
    audioEmbedder.embedAudio = async (clips) => {
      for (const c of clips) seen.push(c.length);
      return embedAudio(clips);
    };
    await searchPublic({ words: "ocean waves", media: "audio" }, { audioEmbedder, providers });
    assert.equal(seen.length, 3);
    // each clip is a 16-bit mono WAV of exactly PREVIEW_MAX_SECONDS, header included
    assert.deepEqual(seen, Array(3).fill(44 + PREVIEW_MAX_SECONDS * 48000 * 2));
  });

  it("ranks video posters by the words and the title and description by their text", async () => {
    const works: Work[] = [
      { id: "v1", title: "harbour", shows: "grey sky" },
      { id: "v2", title: "calm", description: "red fox in snow", shows: "red fox" },
      { id: "v3", title: "red fox cub" },
    ];
    server = await startPublicServer(mediaRoutes("vid", works, wavSaying));
    const providers = [mediaProvider("vid", server.base, ["video"])];
    const embedder = new ScriptedEmbedder();
    const r = await searchPublic({ words: "red fox", media: "video" }, { embedder, providers });
    const byId = (id: string) => r.hits.find((h) => h.id === id) as PublicHit;
    assert.ok(r.hits.every((h) => h.media === "video"));
    assert.equal(byId("v2").signals.find((s) => s.signal === "words-image")?.rank, 1);
    assert.equal(
      byId("v3").signals.some((s) => s.signal === "words-image"),
      false,
    );
    assert.ok(byId("v3").signals.some((s) => s.signal === "words-text"));
    assert.equal(byId("v3").signals.find((s) => s.signal === "words-text")?.rank, 1);
    assert.equal(byId("v2").signals.find((s) => s.signal === "words-text")?.rank, 2);
    assert.equal(
      r.calls.some((c) => c.purpose === "preview"),
      false,
    );
  });

  it("rejects what does not fit the media kind before any request", async () => {
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, wavSaying));
    const providers = [mediaProvider("snd", server.base, ["audio"]), provider("pic", server.base)];
    const embedder = new ScriptedEmbedder();
    const audioEmbedder = new ScriptedAudioEmbedder();
    const o = { embedder, audioEmbedder, providers };
    const b64 = Buffer.from("x").toString("base64");
    await rejects(searchPublic({ words: "w", media: "music" as never }, o));
    await rejects(searchPublic({ words: "w", media: "image", like: { audio: b64 } }, o));
    await rejects(searchPublic({ words: "w", media: "audio", like: { image: b64 } }, o));
    await rejects(searchPublic({ words: "w", media: "audio" }, { providers }));
    await assert.rejects(
      searchPublic({ words: "w", media: "audio", providers: ["pic"] }, o),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "invalid_input" &&
        e.message === "pic does not search audio" &&
        String(e.hint).includes("snd") &&
        (e.details as { provider: string; media: string }).media === "audio",
    );
    assert.equal(server.requests.length, 0);
  });

  it("selects by default only providers serving the kind, and a dry run plans previews", async () => {
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, wavSaying));
    const providers = [
      mediaProvider("snd", server.base, ["audio"]),
      provider("pic", server.base),
      mediaProvider("both", server.base, ["image", "video"]),
    ];
    const dry = await searchPublic({ words: "w", media: "audio", dryRun: true }, { providers });
    assert.deepEqual(
      dry.providers.map((p) => p.id),
      ["snd"],
    );
    assert.deepEqual(dry.planned, [
      { provider: "snd", paid: false, search: 1, thumbnails: 0, previews: 20 },
    ]);
    assert.equal(dry.plannedCalls, 21);
    const video = await searchPublic({ words: "w", media: "video", dryRun: true }, { providers });
    assert.deepEqual(
      video.planned.map((x) => [x.provider, x.thumbnails, x.previews]),
      [["both", 20, 0]],
    );
    const image = await searchPublic({ words: "w", dryRun: true }, { providers });
    assert.deepEqual(
      image.providers.map((p) => p.id),
      ["pic", "both"],
    );
    assert.equal(server.requests.length, 0);
  });

  it("keeps previews for the query only: the same query fetches them again", async () => {
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, wavSaying));
    const providers = [mediaProvider("snd", server.base, ["audio"])];
    const audioEmbedder = new ScriptedAudioEmbedder();
    const q = { words: "ocean waves", media: "audio" as const };
    const first = await searchPublic(q, { audioEmbedder, providers });
    const second = await searchPublic(q, { audioEmbedder, providers });
    for (const r of [first, second]) {
      assert.equal(r.calls.filter((c) => c.purpose === "preview").length, 3);
    }
    assert.equal(server.requests.filter((x) => x.path.includes("/clip/")).length, 6);
  });

  it("ranks a clip that cannot be decoded by provider order and records the failure", async () => {
    const clip = (text: string) =>
      text === "ocean waves" ? Buffer.from("not audio") : wavSaying(text);
    server = await startPublicServer(mediaRoutes("snd", SOUNDS, clip));
    const providers = [mediaProvider("snd", server.base, ["audio"])];
    const audioEmbedder = new ScriptedAudioEmbedder();
    const r = await searchPublic(
      { words: "ocean waves", media: "audio" },
      { audioEmbedder, providers, ffmpeg: "/nonexistent/ffmpeg" },
    );
    const sea = r.hits.find((h) => h.id === "s2") as PublicHit;
    assert.deepEqual(
      sea.signals.map((s) => s.signal),
      ["provider"],
    );
    const call = r.calls.find((c) => c.url === `${server?.base}/snd/clip/s2`);
    assert.equal(call?.purpose, "preview");
    assert.match(call?.error ?? "", /FFmpeg/);
    assert.equal(r.hits.length, 3);
  });
});
