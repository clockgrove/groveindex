import type { IndexDescription, SpaceDescription } from "./contract/description.ts";
import type {
  Example,
  FindQuery,
  FindResult,
  IndexHit,
  Signal,
  SpaceLeftOut,
} from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import { readOptions, withDeadline } from "./deadline.ts";
import { missingExample, skippedExample } from "./example-diagnostics.ts";
import { GroveIndexError } from "./errors.ts";
import { RRF_K, fuseGroups, poolFor } from "./find.ts";
import { signalOrder } from "./signals.ts";
import { sharingWords } from "./query-words.ts";
import { perValue } from "./per-value.ts";
import { searchPage } from "./search-page.ts";
import { withEmbedWords } from "./word-preference.ts";
import { checkOwn } from "./own.ts";

const signalKey = (s: Signal): string => `${s.signal}:${s.space ?? ""}:${s.example ?? ""}`;

/** Reciprocal Rank Fusion over hits of any collections; a document is its collection and id. */
export function fuseHits(lists: IndexHit[][], k = RRF_K): IndexHit[] {
  const docs = new Map<string, { hit: IndexHit; best: number; score: number; signals: Signal[] }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((hit, i) => {
      const key = `${hit.collection}\0${hit.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      const position = i + 1;
      const entry = docs.get(key);
      if (entry === undefined) {
        docs.set(key, {
          hit,
          best: position,
          score: 1 / (k + position),
          signals: [...hit.signals],
        });
        return;
      }
      entry.score += 1 / (k + position);
      if (position < entry.best) {
        entry.best = position;
        entry.hit = hit;
      }
      const known = new Set(entry.signals.map(signalKey));
      for (const s of hit.signals) {
        if (!known.has(signalKey(s))) {
          known.add(signalKey(s));
          entry.signals.push(s);
        }
      }
    });
  }
  return [...docs.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.hit.collection < b.hit.collection ? -1 : a.hit.collection > b.hit.collection ? 1 : 0) ||
        (a.hit.id < b.hit.id ? -1 : a.hit.id > b.hit.id ? 1 : 0),
    )
    .map((e, i) => ({ ...e.hit, rank: i + 1, score: e.score, signals: e.signals }));
}

type Searchable = Pick<IndexDescription, "backend"> & {
  spaces: (Pick<SpaceDescription, "id" | "revision"> &
    Partial<Pick<SpaceDescription, "paid" | "inputs">>)[];
};

const spaceLabels = (d: Searchable): string[] =>
  d.spaces.map((x) => `${x.id}@${x.revision}`).sort();

// A tenant read slot covers the entire fan-out, including siblings of a failed request.
async function settleReads<T>(reads: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(reads);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

const isForbidden = (error: unknown) =>
  error instanceof GroveIndexError && error.code === "forbidden";

/** What an index searches in. A key that may not describe it learns this from a find. */
async function searchable(index: Index): Promise<Searchable> {
  try {
    return await index.describe(readOptions());
  } catch (error) {
    if (!isForbidden(error)) throw error;
    const [found] = (await index.find({ limit: 1, ...readOptions() })).indexes;
    if (!found?.spaces) throw error;
    return { backend: found.backend, spaces: found.spaces };
  }
}

/** One query across several indexes, local or served; rankings fuse per input, then across inputs with equal weight, ties keeping index order. */
export async function findAcross(indexes: Index[], query: FindQuery): Promise<FindResult> {
  return findIndexes(indexes, query);
}

/** @internal A multi-collection request may opt individual indexes out of paid word embedding. */
export async function findIndexes(
  indexes: Index[],
  query: FindQuery,
  skipWords: boolean[] = [],
): Promise<FindResult> {
  for (const index of indexes) checkOwn("index", index);
  return withDeadline(query, () => sharingWords(() => searchIndexes(indexes, query, skipWords)));
}

async function searchIndexes(
  indexes: Index[],
  query: FindQuery,
  skipWords: boolean[],
): Promise<FindResult> {
  let page = searchPage(query);
  const [first] = indexes;
  if (first === undefined) return { hits: [], fresh: true, indexes: [] };
  const queryFor = (at: number) => withEmbedWords(query, !skipWords[at]);
  if (indexes.length === 1) return first.find({ ...queryFor(0), ...readOptions() });

  if (!skipWords.includes(true)) {
    const together = first.findTogether?.(indexes, { ...query, ...readOptions() });
    if (together) return together;
  }
  const keep = perValue(query.perValue);
  const described = await settleReads(indexes.map(searchable));
  const access = query.filter?.filter((term) => term.access);
  const base = described[0]!;
  for (const d of described) {
    if (JSON.stringify(spaceLabels(d)) !== JSON.stringify(spaceLabels(base))) {
      if (access?.length) {
        throw new GroveIndexError("embedder_changed", "The indexes use different embedders.");
      }
      throw new GroveIndexError(
        "embedder_changed",
        `The indexes were built by different embedders: ${spaceLabels(base).join(", ")} and ${spaceLabels(d).join(", ")}.`,
        { details: { embedders: described.map((x) => spaceLabels(x).join(", ")) } },
      );
    }
  }

  const examples = query.like === undefined ? [] : [query.like].flat();
  // A filtered first index supplies only labels. Keep its order for ranking.
  const detailed = described.find((d) => d.spaces[0]?.paid !== undefined);
  const exampleSpaces =
    detailed && detailed !== base
      ? base.spaces.map((space) => detailed.spaces.find((s) => s.id === space.id) ?? space)
      : base.spaces;
  const skipped: SpaceLeftOut[] = [];
  const resolved: Example[] = [];
  const callerOf: number[] = [];
  for (const [position, example] of examples.entries()) {
    if ("vector" in example) {
      resolved.push(example);
      callerOf.push(position);
      continue;
    }
    let found = false;
    let refused: unknown;
    spaces: for (const space of exampleSpaces) {
      for (const index of indexes) {
        const vector = await index
          .exampleVector(example, space.id, {
            ...readOptions(),
            ...(query.embedQuery === true && { embedQuery: true }),
            ...(access?.length && { filter: access }),
          })
          .catch((error) => {
            // Another index may hold the example.
            if (!isForbidden(error)) throw error;
            refused = error;
            return null;
          });
        if (vector === null) continue;
        resolved.push({ vector, space: space.id });
        callerOf.push(position);
        found = true;
        continue spaces;
      }
      const omission = skippedExample(example, space, query.embedQuery === true);
      if (omission) skipped.push(omission);
    }
    if (!found) {
      if (refused) throw refused;
      throw await missingExample(example, exampleSpaces);
    }
  }

  const { limit } = page;
  const pool = poolFor(limit);
  // Each request to a server respects the page limit. Apply the score floor only after fusion.
  const unranked = !query.words?.trim() && !resolved.length;
  const results = await settleReads(
    indexes.map(async (index, at) => {
      const local = described[at]?.backend === "local";
      const request = {
        ...queryFor(at),
        ...readOptions(),
        minScore: unranked ? query.minScore : undefined,
        cursor: undefined,
        passages: unranked && !keep ? query.passages : undefined,
        context: unranked && !keep ? query.context : undefined,
        like: resolved.length === 0 ? undefined : resolved,
        limit: local && !unranked ? pool : query.limit,
        merge: { limit: local ? limit : query.limit, examples: callerOf },
      };
      const result = await index.find(request);
      const read = { ...result, index, request, local, hits: [...result.hits] };
      if (!unranked && !local) await readTo(read, pool);
      return read;
    }),
  );
  const fresh = results.every((r) => r.fresh);
  const freshness = results.flatMap((r) => r.indexes);
  const leftOut = new Map<string, SpaceLeftOut>();
  for (const omissions of [...results.map((r) => r.spacesLeftOut ?? []), skipped])
    for (const l of omissions) leftOut.set(JSON.stringify([l.space, l.input, l.reason]), l);
  const pendingVectors = results.reduce((sum, r) => sum + (r.pendingVectors ?? 0), 0);
  const left = {
    ...(pendingVectors && { pendingVectors }),
    ...(leftOut.size > 0 && { spacesLeftOut: [...leftOut.values()] }),
  };

  if (query.limit === undefined) {
    const effective = Math.min(limit, ...results.map((r) => r.merge?.limit ?? limit));
    page = searchPage({ ...query, limit: effective });
  }

  if (unranked) {
    const hits: IndexHit[] = [];
    const held: number[] = [];
    let skip = page.offset;
    for (const [at, result] of results.entries()) {
      const total = keep ? undefined : result.merge?.total;
      if (total !== undefined && skip >= total) {
        skip -= total;
        continue;
      }
      let chunk: FindResult = result;
      // Built-in indexes report the count, so a deep page never replays earlier pages.
      if (total !== undefined && skip > 0) {
        chunk = await result.index.find({
          ...result.request,
          ...readOptions(),
          cursor: String(skip),
        });
        skip = 0;
      }
      for (;;) {
        if (keep) {
          for (const hit of chunk.hits) {
            if (!keep(hit.fields)) continue;
            if (skip > 0) skip--;
            else if (hits.length === page.limit)
              return withDetails({ hits, nextCursor: String(page.offset + hits.length) }, held);
            else {
              held.push(at);
              hits.push({ ...hit, rank: page.offset + hits.length + 1 });
            }
          }
        } else {
          const start = Math.min(skip, chunk.hits.length);
          skip -= start;
          const end = start + page.limit - hits.length;
          for (const hit of chunk.hits.slice(start, end))
            hits.push({ ...hit, rank: page.offset + hits.length + 1 });
          if (hits.length === page.limit) {
            const more =
              chunk.nextCursor !== undefined ||
              end < chunk.hits.length ||
              results.slice(at + 1).some((r) => r.hits.length);
            return {
              hits,
              ...left,
              fresh,
              indexes: freshness,
              ...(more && { nextCursor: String(page.offset + hits.length) }),
            };
          }
        }
        if (!chunk.nextCursor || !chunk.hits.length) break;
        chunk = await result.index.find({
          ...result.request,
          ...readOptions(),
          // Each local read lists all names. Double the batch when a cap forces a deeper scan.
          ...(keep && result.local && { limit: Math.max(100, chunk.hits.length * 2) }),
          cursor: chunk.nextCursor,
        });
      }
    }
    return keep ? withDetails({ hits }, held) : { hits, ...left, fresh, indexes: freshness };
  }

  // The first hits of each index stand in one order. What only a deeper read finds follows them,
  // so that a page's order does not depend on how deep it reads.
  const merged: IndexHit[] = [];
  const seen = new Set<string>();
  const holder = new Map<string, number>();
  for (let depth = pool; ; depth *= 2) {
    if (depth > pool) await settleReads(results.map((r) => readTo(r, depth)));
    const read = results.map((r) => r.hits.slice(0, depth));
    for (const [at, hits] of read.entries()) for (const hit of hits) holder.set(docKey(hit), at);
    for (const hit of fused(read, query, examples.length, base)) {
      if (seen.has(docKey(hit))) continue;
      seen.add(docKey(hit));
      if (keep && (hit.score < (query.minScore ?? -Infinity) || !keep(hit.fields))) continue;
      merged.push({ ...hit, rank: merged.length + 1 });
    }
    const more = results.some((r) => r.nextCursor !== undefined || r.hits.length > depth);
    if (!more || merged.length > page.offset + page.limit) break;
  }
  const found = page.slice(merged);
  return withDetails(
    found,
    found.hits.map((hit) => holder.get(docKey(hit))),
  );

  // Passages and context are looked up only for the hits returned.
  async function withDetails(
    found: Pick<FindResult, "hits" | "nextCursor">,
    held: (number | undefined)[],
  ): Promise<FindResult> {
    if (query.passages !== undefined || query.context) {
      const lists = await settleReads(
        results.map(async ({ index, request }, at) => {
          const ids = found.hits.flatMap((hit, i) => (held[i] === at ? [hit.id] : []));
          if (!ids.length) return new Map<string, IndexHit>();
          const { hits } = await index.find({
            ...request,
            ...readOptions(),
            include: undefined,
            passages: query.passages,
            context: query.context,
            filter: [...(request.filter ?? []), { field: "id", op: "in", value: ids }],
            limit: ids.length,
          });
          return new Map(hits.map((hit) => [hit.id, hit]));
        }),
      );
      found.hits = found.hits.map((hit, i) => {
        const { passages, context } = lists[held[i]!]?.get(hit.id) ?? {};
        const own = passages?.filter((p) => p.view === hit.view) ?? [];
        return {
          ...hit,
          ...(passages && { passages: [...own, ...passages.filter((p) => p.view !== hit.view)] }),
          ...(context && { context }),
        };
      });
    }
    return { ...found, ...left, fresh, indexes: freshness };
  }
}

/** An index's hits so far, best first, and where its next ones start. */
interface Read {
  index: Index;
  request: FindQuery;
  local: boolean;
  hits: IndexHit[];
  nextCursor?: string;
}

/** Reads on until an index gave `depth` hits or has no more. */
async function readTo(read: Read, depth: number): Promise<void> {
  while (read.nextCursor !== undefined && read.hits.length < depth) {
    // An index in this process has no page limit, so it gives them all at once.
    const more = read.local ? { limit: depth } : { cursor: read.nextCursor };
    const next = await read.index.find({ ...read.request, ...readOptions(), ...more });
    read.hits = read.local ? next.hits : [...read.hits, ...next.hits];
    read.nextCursor = next.hits.length ? next.nextCursor : undefined;
    if (read.local) return;
  }
}

const docKey = (h: IndexHit): string => `${h.collection}\0${h.id}`;

/** The hits of several indexes in one order. */
function fused(
  read: IndexHit[][],
  query: FindQuery,
  examples: number,
  base: Searchable,
): IndexHit[] {
  const all = read.flatMap((hits, at) => hits.map((hit) => ({ hit, at })));
  if (!all.some((a) => a.hit.signals.length > 0)) return all.map(({ hit }) => hit);

  const keys = new Map<string, Signal>();
  for (const { hit } of all) for (const s of hit.signals) keys.set(signalKey(s), s);
  if (read.filter((hits) => hits.length > 0).length === 1) {
    // A lone ranking is raw locally, but merged scores have always been reciprocal ranks.
    return all.map(({ hit }, i) =>
      keys.size === 1 ? { ...hit, score: 1 / (RRF_K + i + 1) } : hit,
    );
  }

  const origin = new Map<string, { at: number; rank: number }>();
  for (const { hit, at } of all) {
    const known = origin.get(docKey(hit));
    if (known === undefined || at < known.at || (at === known.at && hit.rank < known.rank)) {
      origin.set(docKey(hit), { at, rank: hit.rank });
    }
  }
  const byOrigin = (a: IndexHit, b: IndexHit): number => {
    const x = origin.get(docKey(a)) as { at: number; rank: number };
    const y = origin.get(docKey(b)) as { at: number; rank: number };
    return x.at - y.at || x.rank - y.rank;
  };
  const fuse = (lists: IndexHit[][]): IndexHit[] =>
    fuseHits(lists)
      .sort((a, b) => b.score - a.score || byOrigin(a, b))
      .map((h, i) => ({ ...h, rank: i + 1 }));

  const spaceIndex = (name: string | undefined): number =>
    base.spaces.findIndex((x) => x.id === name);
  const ordered = [...keys.values()].sort(
    (a, b) =>
      signalOrder.indexOf(a.signal) - signalOrder.indexOf(b.signal) ||
      spaceIndex(a.space) - spaceIndex(b.space) ||
      (a.example ?? 0) - (b.example ?? 0),
  );
  const lists = ordered.map((key) => {
    const carrying: { hit: IndexHit; signal: Signal; at: number }[] = [];
    for (const { hit, at } of all) {
      const signal = hit.signals.find((s) => signalKey(s) === signalKey(key));
      if (signal !== undefined) carrying.push({ hit, signal, at });
    }
    carrying.sort(
      (a, b) => b.signal.score - a.signal.score || a.at - b.at || a.signal.rank - b.signal.rank,
    );
    return carrying.map(({ hit, signal }, i) => ({
      ...hit,
      signals: [{ ...signal, rank: i + 1 }],
    }));
  });
  const requested: { example?: number }[] = [];
  if (query.words?.trim()) requested.push({});
  for (let example = 0; example < examples; example++) requested.push({ example });
  return fuseGroups(ordered, (at) => fuse(at.map((i) => lists[i] as IndexHit[])), fuse, requested);
}
