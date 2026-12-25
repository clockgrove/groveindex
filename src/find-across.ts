import type { IndexDescription } from "./contract/description.ts";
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
import { GroveIndexError } from "./errors.ts";
import { RRF_K, type SignalName, fuseGroups, poolFor } from "./find.ts";
import { searchPage } from "./search-page.ts";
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

const SIGNAL_ORDER: Record<SignalName, number> = {
  "words-image": 0,
  "words-audio": 1,
  "words-text": 2,
  "words-fulltext": 3,
  example: 4,
};

type Searchable = Pick<IndexDescription, "backend"> & {
  spaces: { id: string; revision: string }[];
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
  for (const index of indexes) checkOwn("index", index);
  return withDeadline(query, () => searchIndexes(indexes, query));
}

async function searchIndexes(indexes: Index[], query: FindQuery): Promise<FindResult> {
  let page = searchPage(query);
  const [first] = indexes;
  if (first === undefined) return { hits: [], fresh: true, indexes: [] };
  if (indexes.length === 1) return first.find({ ...query, ...readOptions() });

  const together = first.findTogether?.(indexes, { ...query, ...readOptions() });
  if (together) return together;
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
    for (const space of base.spaces) {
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
        break;
      }
    }
    if (!found) {
      if (refused) throw refused;
      throw new GroveIndexError(
        "invalid_input",
        `No indexed media for ${JSON.stringify(example)}.`,
        { details: { example } },
      );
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
        ...query,
        ...readOptions(),
        minScore: unranked ? query.minScore : undefined,
        cursor: undefined,
        passages: unranked ? query.passages : undefined,
        context: unranked ? query.context : undefined,
        like: resolved.length === 0 ? undefined : resolved,
        limit: local && !unranked ? pool : query.limit,
        merge: { limit: local ? limit : query.limit, examples: callerOf },
      };
      const result = await index.find(request);
      if (unranked) return { ...result, index, request };
      const hits = [...result.hits];
      let cursor = result.nextCursor;
      while (cursor !== undefined && hits.length < pool) {
        const next = await index.find({ ...request, ...readOptions(), cursor });
        if (!next.hits.length) break;
        hits.push(...next.hits);
        cursor = next.nextCursor;
      }
      return { ...result, index, request, hits: hits.slice(0, pool) };
    }),
  );
  const fresh = results.every((r) => r.fresh);
  const freshness = results.flatMap((r) => r.indexes);
  const leftOut = new Map<string, SpaceLeftOut>();
  for (const r of results)
    for (const l of r.spacesLeftOut ?? [])
      leftOut.set(JSON.stringify([l.space, l.input, l.reason]), l);
  const left = leftOut.size > 0 ? { spacesLeftOut: [...leftOut.values()] } : {};

  if (query.limit === undefined) {
    const effective = Math.min(limit, ...results.map((r) => r.merge?.limit ?? limit));
    page = searchPage({ ...query, limit: effective });
  }

  if (unranked) {
    const hits: IndexHit[] = [];
    let skip = page.offset;
    for (const [at, result] of results.entries()) {
      const total = result.merge?.total;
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
        if (!chunk.nextCursor || !chunk.hits.length) break;
        chunk = await result.index.find({
          ...result.request,
          ...readOptions(),
          cursor: chunk.nextCursor,
        });
      }
    }
    return { hits, ...left, fresh, indexes: freshness };
  }

  const all = results.flatMap((r, at) => r.hits.map((hit) => ({ hit, at })));
  /** One page, with its hits' passages and context, which are looked up only for the hits returned. */
  const answer = async (merged: IndexHit[]): Promise<FindResult> => {
    const found = page.slice(merged);
    if (query.passages !== undefined || query.context) {
      const holder = new Map(
        all.map(({ hit, at }) => [JSON.stringify([hit.collection, hit.id]), at]),
      );
      const held = found.hits.map((hit) => holder.get(JSON.stringify([hit.collection, hit.id])));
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
  };
  const ranked = (hits: IndexHit[]): IndexHit[] => hits.map((h, i) => ({ ...h, rank: i + 1 }));

  if (!all.some((a) => a.hit.signals.length > 0)) {
    const hits = all.map((a, i) => ({ ...a.hit, rank: i + 1, signals: [] }));
    return answer(hits);
  }

  const keys = new Map<string, Signal>();
  for (const { hit } of all) for (const s of hit.signals) keys.set(signalKey(s), s);
  if (results.filter((r) => r.hits.length > 0).length === 1) {
    // A lone ranking is raw locally, but merged scores have always been reciprocal ranks.
    const hits = all.map(({ hit }, i) =>
      keys.size === 1 ? { ...hit, score: 1 / (RRF_K + i + 1) } : hit,
    );
    return answer(hits);
  }

  const docKey = (h: IndexHit): string => `${h.collection}\0${h.id}`;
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
    ranked(fuseHits(lists).sort((a, b) => b.score - a.score || byOrigin(a, b)));

  const spaceIndex = (name: string | undefined): number =>
    base?.spaces.findIndex((x) => x.id === name) ?? -1;
  const ordered = [...keys.values()].sort(
    (a, b) =>
      SIGNAL_ORDER[a.signal] - SIGNAL_ORDER[b.signal] ||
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
  examples.forEach((_, example) => requested.push({ example }));
  const fused = fuseGroups(
    ordered,
    (at) => fuse(at.map((i) => lists[i] as IndexHit[])),
    fuse,
    requested,
  );
  return answer(ranked(fused));
}
