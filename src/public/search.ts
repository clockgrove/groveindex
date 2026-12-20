import { AUDIO_RATE, decodeAudio, encodeWav, isWav, resolveFfmpeg } from "../audio.ts";
import type { IndexHit } from "../contract.ts";
import { cosine, type Embedder } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { RRF_K } from "../find.ts";
import {
  isLicence,
  mediaOf,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_SECONDS,
  PUBLIC_MEDIA,
  type PublicMedia,
  redactUrl,
  requireCredential,
  type PublicCall,
  type PublicCandidate,
  type PublicContext,
  type PublicHit,
  type PublicLicence,
  type PublicProvider,
  type PublicRules,
  type PublicSignal,
} from "./provider.ts";

export const PUBLIC_POOL_MAX = 20;

export interface PublicQuery {
  /** Required, non-empty after trim: providers are searched by words only. */
  words: string;
  /** default "image" */
  media?: PublicMedia;
  /** Re-ranks the candidates the words found; never adds any. Base64 image (image, video) or audio (audio), or a vector of the space the kind ranks in. */
  example?: { image: string } | { audio: string } | { vector: number[] };
  /** Provider ids to call; default every provider that is neither paid nor keyed. A paid or keyed one is called only when named here. */
  providers?: string[];
  /** default 10 */
  limit?: number;
  licences?: PublicLicence[];
  /** Validate and report what would be requested, without any request or embedding. */
  dryRun?: boolean;
  /** With a paid (hosted) embedder: send the words, every thumbnail and the example image to it. Without it such an embedder is refused before any request. */
  embedQuery?: boolean;
}

export interface PublicResult {
  hits: PublicHit[];
  /** Every HTTP request made to a provider, in the order made. */
  calls: PublicCall[];
  /** The providers called, with the rules they declare. */
  providers: { id: string; paid: boolean; rules: PublicRules }[];
  /** How many of `calls` went to a paid provider. */
  paidCalls: number;
  /** Per provider, the requests the search would make; thumbnails and previews are upper bounds. */
  planned: {
    provider: string;
    paid: boolean;
    search: number;
    thumbnails: number;
    previews: number;
  }[];
  /** The sum of planned search, thumbnails and previews. */
  plannedCalls: number;
  dryRun: boolean;
}

export interface SearchPublicOptions {
  /** Ranks the thumbnails; a dry run needs none. */
  embedder?: Embedder;
  providers: PublicProvider[];
  /** Ranks audio previews: an embedder of the audio-text space, with embedAudio. */
  audioEmbedder?: Embedder;
  /** The FFmpeg binary that decodes previews that are not WAV. */
  ffmpeg?: string;
  /** Where `gidx setup` installed FFmpeg; the default models folder when absent. */
  modelsDir?: string;
  /** default globalThis.fetch */
  fetch?: typeof fetch;
}

interface Candidate {
  key: string;
  provider: string;
  candidate: PublicCandidate;
  bytes?: Uint8Array;
  vector?: Float32Array;
}

const keyOf = (provider: string, id: string) => `${provider}\0${id}`;

function invalid(message: string, hint: string, details?: Record<string, unknown>): never {
  throw new GroveIndexError("invalid_input", message, details ? { hint, details } : { hint });
}

export async function searchPublic(
  query: PublicQuery,
  o: SearchPublicOptions,
): Promise<PublicResult> {
  if (typeof query.words !== "string" || query.words.trim() === "") {
    invalid("words are empty", "Words are required; an example only re-ranks.");
  }
  const limit = query.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 0) {
    invalid("limit must be a non-negative integer", "Pass a whole number of hits, 0 or more.", {
      limit,
    });
  }
  const licences = query.licences;
  for (const l of licences ?? []) {
    if (!isLicence(l)) {
      invalid(
        `unknown licence "${l}"`,
        "Use a licence code such as cc0, by or by-sa, or unknown.",
        {
          licence: l,
        },
      );
    }
  }
  const media = query.media ?? "image";
  if (!(PUBLIC_MEDIA as readonly string[]).includes(media)) {
    invalid(`unknown media "${media}"`, `Use one of: ${PUBLIC_MEDIA.join(", ")}.`, { media });
  }
  const example = query.example;
  if (example && "audio" in example && media !== "audio") {
    invalid("an audio example needs media audio", "Pass an image example for image and video.", {
      media,
    });
  }
  if (example && "image" in example && media === "audio") {
    invalid("an image example does not fit media audio", "Pass an audio example for audio.", {
      media,
    });
  }
  const known = o.providers.map((p) => p.id);
  let selected: PublicProvider[];
  if (query.providers === undefined) {
    selected = o.providers.filter(
      (p) => !p.paid && p.credential === undefined && mediaOf(p).includes(media),
    );
  } else {
    selected = [];
    for (const id of new Set(query.providers)) {
      const p = o.providers.find((x) => x.id === id);
      if (!p) {
        invalid(`unknown provider "${id}"`, `Name one of: ${known.join(", ")}.`, {
          provider: id,
          known,
        });
      }
      if (!mediaOf(p).includes(media)) {
        const serving = o.providers.filter((x) => mediaOf(x).includes(media)).map((x) => x.id);
        invalid(
          `${id} does not search ${media}`,
          serving.length > 0
            ? `Name one of: ${serving.join(", ")}.`
            : `No provider searches ${media}.`,
          { provider: id, media },
        );
      }
      selected.push(p);
    }
  }
  for (const p of selected) requireCredential(p);
  const providers = selected.map((p) => ({ id: p.id, paid: p.paid, rules: p.rules }));
  const calls: PublicCall[] = [];
  const pool = Math.min(Math.max(limit, 1) * 2, PUBLIC_POOL_MAX);
  const planned = selected.map((p) => ({
    provider: p.id,
    paid: p.paid,
    search:
      limit === 0
        ? 0
        : (p.plan?.({
            words: query.words,
            limit: pool,
            media,
            ...(licences ? { licences } : {}),
          }) ?? 1),
    thumbnails: limit === 0 || media === "audio" ? 0 : pool,
    previews: limit === 0 || media !== "audio" ? 0 : pool,
  }));
  const plannedCalls = planned.reduce((n, x) => n + x.search + x.thumbnails + x.previews, 0);
  const dryRun = query.dryRun === true;
  if (limit === 0 || dryRun) {
    return { hits: [], calls, providers, paidCalls: 0, planned, plannedCalls, dryRun };
  }
  const audio = media === "audio";
  const embedder = audio ? o.audioEmbedder : o.embedder;
  const embedClipsOf = audio ? embedder?.embedAudio : embedder?.embedImages;
  if (!embedder || !embedClipsOf) {
    if (audio) {
      invalid(
        "the audio embedder takes no audio",
        "Public audio search ranks previews: pass an embedder of the audio-text space.",
        { space: embedder?.id ?? null },
      );
    }
    invalid(
      "the embedder takes no images",
      "Public search ranks thumbnails: pass an embedder of the image-text space.",
      { space: embedder?.id ?? null },
    );
  }
  if (embedder.paid === true && query.embedQuery !== true) {
    invalid(
      `${embedder.id} is a hosted embedder: public search would send it the words, every ${audio ? "audio preview" : "thumbnail"} and the example`,
      "Pass embedQuery: true (--embed-query, the find_public flag embedQuery) to send them, or use a local embedder.",
      { space: embedder.id },
    );
  }
  const embedClips = (clips: Uint8Array[]) => embedClipsOf.call(embedder, clips);
  const clipPurpose = audio ? "preview" : "thumbnail";
  const clipUrl = (c: Candidate) => (audio ? c.candidate.preview : c.candidate.thumbnail);

  let ffmpeg: string | null | undefined;
  // a preview is cut to its first PREVIEW_MAX_SECONDS; the caller's own example is kept whole
  const clipWav = async (bytes: Uint8Array, maxSeconds?: number): Promise<Uint8Array> => {
    const wav = isWav(bytes);
    if (!wav)
      ffmpeg ??= resolveFfmpeg({
        ...(o.ffmpeg === undefined ? {} : { ffmpeg: o.ffmpeg }),
        ...(o.modelsDir === undefined ? {} : { modelsDir: o.modelsDir }),
      });
    const samples = await decodeAudio(bytes, { ffmpeg: ffmpeg ?? null });
    const max = maxSeconds === undefined ? Infinity : maxSeconds * AUDIO_RATE;
    if (samples.length > max) return encodeWav(samples.subarray(0, max));
    return wav ? bytes : encodeWav(samples);
  };

  const doFetch = o.fetch ?? globalThis.fetch;
  const allowed = licences ? new Set<PublicLicence>(licences) : undefined;

  const contextFor = (provider: string): PublicContext => ({
    async fetch(purpose, url, init) {
      const call: PublicCall = {
        provider,
        purpose,
        method: init?.method ?? "GET",
        url: redactUrl(url),
        status: null,
      };
      calls.push(call);
      try {
        const response = await doFetch(url, init);
        call.status = response.status;
        return response;
      } catch (e) {
        call.error = e instanceof Error ? e.message : String(e);
        throw e;
      }
    },
  });

  /**
   * Keeps a provider's failure on the call it belongs to, even when that call answered 2xx
   * (a body that is not JSON, a reply that reports an error, a timeout while reading).
   * A failure before any request is recorded as a call of its own with no status.
   */
  const recordFailure = (
    provider: string,
    purpose: PublicCall["purpose"],
    url: string | undefined,
    e: unknown,
  ): void => {
    const message = e instanceof Error ? e.message : String(e);
    const call = calls.findLast(
      (c) => c.provider === provider && (url === undefined || c.url === redactUrl(url)),
    );
    if (call) {
      call.error ??= message;
    } else {
      calls.push({
        provider,
        purpose,
        method: "GET",
        url: url === undefined ? "" : redactUrl(url),
        status: null,
        error: message,
      });
    }
  };

  const perProvider = await Promise.all(
    selected.map(async (p): Promise<Candidate[]> => {
      const ctx = contextFor(p.id);
      let found: PublicCandidate[];
      try {
        found = await p.search(
          { words: query.words, limit: pool, media, ...(licences ? { licences } : {}) },
          ctx,
        );
      } catch (e) {
        recordFailure(p.id, "search", undefined, e);
        return [];
      }
      const kept: Candidate[] = found
        .filter((c) => !allowed || allowed.has(c.licence))
        .map((candidate) => ({ key: keyOf(p.id, candidate.id), provider: p.id, candidate }));
      await Promise.all(
        kept.map(async (c) => {
          if (audio) {
            const url = c.candidate.preview;
            if (!url || !p.preview) return;
            let raw: Uint8Array;
            try {
              raw = await p.preview(c.candidate, ctx);
            } catch (e) {
              recordFailure(p.id, "preview", url, e);
              return;
            }
            try {
              c.bytes = await clipWav(raw.subarray(0, PREVIEW_MAX_BYTES), PREVIEW_MAX_SECONDS);
            } catch (e) {
              // a clip that cannot be decoded is ranked by the provider's order only
              recordFailure(p.id, "preview", url, e);
            }
            return;
          }
          if (!c.candidate.thumbnail) return;
          try {
            c.bytes = await p.thumbnail(c.candidate, ctx);
          } catch (e) {
            // a candidate without a thumbnail is ranked by the provider's order only
            recordFailure(p.id, "thumbnail", c.candidate.thumbnail, e);
          }
        }),
      );
      return kept;
    }),
  );

  const withBytes = perProvider.flat().filter((c) => c.bytes !== undefined);
  const [wordsVector] = await embedder.embedTexts([query.words]);
  if (withBytes.length > 0) {
    let vectors: Float32Array[] | undefined;
    try {
      vectors = await embedClips(withBytes.map((c) => c.bytes as Uint8Array));
    } catch {
      // one undecodable thumbnail rejects the batch: embed each alone to find it
    }
    if (vectors) {
      withBytes.forEach((c, i) => {
        c.vector = vectors[i] as Float32Array;
      });
    } else {
      for (const c of withBytes) {
        try {
          [c.vector] = await embedClips([c.bytes as Uint8Array]);
        } catch (e) {
          // a clip the model cannot read is ranked by the provider's order only
          recordFailure(c.provider, clipPurpose, clipUrl(c), e);
        }
      }
    }
  }
  let exampleVector: Float32Array | undefined;
  if (example) {
    if ("vector" in example) exampleVector = Float32Array.from(example.vector);
    else if ("audio" in example) {
      const wav = await clipWav(new Uint8Array(Buffer.from(example.audio, "base64")));
      [exampleVector] = await embedClips([wav]);
    } else {
      [exampleVector] = await embedClips([Buffer.from(example.image, "base64")]);
    }
  }

  const all = perProvider.flat();
  let textVectors: Float32Array[] | undefined;
  if (media === "video" && all.length > 0 && wordsVector) {
    textVectors = await embedder.embedTexts(
      all.map(
        (c) => c.candidate.title + (c.candidate.description ? `\n${c.candidate.description}` : ""),
      ),
    );
  }
  const signals = new Map<string, PublicSignal[]>(all.map((c) => [c.key, []]));
  const rrf = new Map<string, number>(all.map((c) => [c.key, 0]));
  const addList = (name: PublicSignal["signal"], list: { key: string; score: number }[]) => {
    list.forEach((item, i) => {
      const rank = i + 1;
      signals.get(item.key)?.push({ signal: name, rank, score: item.score });
      rrf.set(item.key, (rrf.get(item.key) ?? 0) + 1 / (RRF_K + rank));
    });
  };
  for (const list of perProvider) {
    addList(
      "provider",
      list.map((c, i) => ({ key: c.key, score: 1 / (i + 1) })),
    );
  }
  const rankBy = (
    vectorOf: (c: Candidate, i: number) => Float32Array | undefined,
    v: Float32Array,
  ) =>
    all
      .map((c, i) => ({ key: c.key, vector: vectorOf(c, i) }))
      .filter((c): c is { key: string; vector: Float32Array } => c.vector !== undefined)
      .map((c) => ({ key: c.key, score: cosine(v, c.vector) }))
      .sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));
  const byVector = (v: Float32Array) => rankBy((c) => c.vector, v);
  if (wordsVector) addList(audio ? "words-audio" : "words-image", byVector(wordsVector));
  if (wordsVector && textVectors) {
    const texts = textVectors;
    addList(
      "words-text",
      rankBy((_, i) => texts[i], wordsVector),
    );
  }
  if (exampleVector) addList("example", byVector(exampleVector));

  const hits = all
    .map((c) => ({ c, score: rrf.get(c.key) ?? 0 }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.c.provider < b.c.provider ? -1 : a.c.provider > b.c.provider ? 1 : 0) ||
        (a.c.candidate.id < b.c.candidate.id ? -1 : a.c.candidate.id > b.c.candidate.id ? 1 : 0),
    )
    .slice(0, limit)
    .map(
      ({ c, score }, i): PublicHit => ({
        ...c.candidate,
        provider: c.provider,
        media,
        rank: i + 1,
        score,
        signals: signals.get(c.key) ?? [],
      }),
    );
  const paid = new Set(selected.filter((p) => p.paid).map((p) => p.id));
  const paidCalls = calls.filter((c) => paid.has(c.provider)).length;
  return { hits, calls, providers, paidCalls, planned, plannedCalls, dryRun };
}

export type FusedHit =
  | { source: "index"; rank: number; score: number; hit: IndexHit }
  | { source: "public"; rank: number; score: number; hit: PublicHit };

/** One list of index and public hits, by RRF over the two lists, each kept whole. */
export function fusePublic(
  indexHits: IndexHit[],
  publicHits: PublicHit[],
  limit = Number.POSITIVE_INFINITY,
): FusedHit[] {
  const items: (FusedHit & { order: number })[] = [
    ...indexHits.map((hit, i) => ({
      source: "index" as const,
      rank: 0,
      score: 1 / (RRF_K + i + 1),
      hit,
      order: 0,
    })),
    ...publicHits.map((hit, i) => ({
      source: "public" as const,
      rank: 0,
      score: 1 / (RRF_K + i + 1),
      hit,
      order: 1,
    })),
  ];
  const position = new Map(items.map((it, i) => [it, i]));
  items.sort(
    (a, b) =>
      b.score - a.score || a.order - b.order || (position.get(a) ?? 0) - (position.get(b) ?? 0),
  );
  return items.slice(0, limit).map(({ order: _order, ...rest }, i) => ({ ...rest, rank: i + 1 }));
}
