import type { IndexHit } from "../contract.ts";
import { cosine, type Embedder } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { RRF_K } from "../find.ts";
import {
  isLicence,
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
  /** Re-ranks the candidates the words found; never adds any. */
  example?: { image: string } | { vector: number[] };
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
  /** Per provider, the requests the search would make; thumbnails is an upper bound. */
  planned: { provider: string; paid: boolean; search: number; thumbnails: number }[];
  /** The sum of planned search and thumbnails. */
  plannedCalls: number;
  dryRun: boolean;
}

export interface SearchPublicOptions {
  /** Ranks the thumbnails; a dry run needs none. */
  embedder?: Embedder;
  providers: PublicProvider[];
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
  const known = o.providers.map((p) => p.id);
  let selected: PublicProvider[];
  if (query.providers === undefined) {
    selected = o.providers.filter((p) => !p.paid && p.credential === undefined);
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
        : (p.plan?.({ words: query.words, limit: pool, ...(licences ? { licences } : {}) }) ?? 1),
    thumbnails: limit === 0 ? 0 : pool,
  }));
  const plannedCalls = planned.reduce((n, x) => n + x.search + x.thumbnails, 0);
  const dryRun = query.dryRun === true;
  if (limit === 0 || dryRun) {
    return { hits: [], calls, providers, paidCalls: 0, planned, plannedCalls, dryRun };
  }
  const embedder = o.embedder;
  const embedImagesOf = embedder?.embedImages;
  if (!embedder || !embedImagesOf) {
    invalid(
      "the embedder takes no images",
      "Public search ranks thumbnails: pass an embedder of the image-text space.",
      { space: embedder?.id ?? null },
    );
  }
  if (embedder.paid === true && query.embedQuery !== true) {
    invalid(
      `${embedder.id} is a hosted embedder: public search would send it the words, every thumbnail and the example image`,
      "Pass embedQuery: true (--embed-query, the find_public flag embedQuery) to send them, or use a local embedder.",
      { space: embedder.id },
    );
  }
  const embedImages = (images: Uint8Array[]) => embedImagesOf.call(embedder, images);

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
          { words: query.words, limit: pool, ...(licences ? { licences } : {}) },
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
      vectors = await embedImages(withBytes.map((c) => c.bytes as Uint8Array));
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
          [c.vector] = await embedImages([c.bytes as Uint8Array]);
        } catch (e) {
          // a thumbnail the image model cannot read is ranked by the provider's order only
          recordFailure(c.provider, "thumbnail", c.candidate.thumbnail, e);
        }
      }
    }
  }
  let example: Float32Array | undefined;
  if (query.example) {
    if ("vector" in query.example) example = Float32Array.from(query.example.vector);
    else {
      const [v] = await embedImages([Buffer.from(query.example.image, "base64")]);
      example = v;
    }
  }

  const all = perProvider.flat();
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
  const byVector = (v: Float32Array) =>
    all
      .filter((c) => c.vector)
      .map((c) => ({ key: c.key, score: cosine(v, c.vector as Float32Array) }))
      .sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));
  if (wordsVector) addList("words-image", byVector(wordsVector));
  if (example) addList("example", byVector(example));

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
