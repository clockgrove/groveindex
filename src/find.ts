/**
 * The search index of one tree: fresh before every query
 * unless another process holds the write lock, in which case the query answers at once from the
 * current table with `fresh: false` and writes nothing.
 */
import type { Embedder } from "./embedder.ts";
import { refreshTree, type RefreshStats } from "./indexer.ts";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import type { Source } from "./source.ts";
import { acquireWriteLock, tryAcquireWriteLock, type WriteLock } from "./lock.ts";
import type { BuiltFrom, Fields, FilterTerm, Hit, Row, Store, StoreQuery } from "./store.ts";
import { checkTerms, parseWhere, resolveOrdered } from "./where.ts";

/** Reciprocal Rank Fusion's constant. */
export const RRF_K = 60;

export interface FindOptions {
  /** A words query: fused image-vector, text-vector and full-text rankings. */
  words?: string;
  /** `field=value`, `!=`, `<`, `>`, `<=`, `>=` terms, all of which must match. */
  where?: string | string[];
  /** Structured terms, checked against the declaration; all must match with `where`. */
  filter?: FilterTerm[];
  /** Search every tree in the store, not only this one. */
  allTrees?: boolean;
  limit?: number;
}

export interface FindHit {
  id: string;
  uri: string;
  rank: number;
  score: number;
  path: string;
  view: string;
  fields: Row["fields"];
  text?: string;
}

export interface FindResult {
  hits: FindHit[];
  fresh: boolean;
  builtFrom: BuiltFrom | undefined;
}

export const documentOf = (h: Hit): string => `${h.row.tree}\0${h.row.id}`;

/** Keeps each document's first row, in the order given: its best view in that ranking. */
export function bestViewPerDocument(hits: Hit[]): Hit[] {
  const seen = new Set<string>();
  return hits.filter((h) => {
    const doc = documentOf(h);
    if (seen.has(doc)) return false;
    seen.add(doc);
    return true;
  });
}

/**
 * Reciprocal Rank Fusion over documents: each list is first cut to one row per document, its
 * best view there, and a document scores Σ 1 / (k + rank), rank from 1. A document keeps the
 * view of its best rank, earlier lists winning ties, so with the image-vector list first a
 * multi-view document answers at the view that looks most like the words.
 */
export function rrf(lists: Hit[][], k = RRF_K): Hit[] {
  const fused = new Map<string, { row: Row; score: number; best: number }>();
  for (const list of lists) {
    bestViewPerDocument(list).forEach((h, i) => {
      const doc = documentOf(h);
      const had = fused.get(doc);
      const add = 1 / (k + i + 1);
      if (!had) fused.set(doc, { row: h.row, score: add, best: i });
      else {
        had.score += add;
        if (i < had.best) Object.assign(had, { row: h.row, best: i });
      }
    });
  }
  return [...fused.values()]
    .map(({ row, score }) => ({ row, score }))
    .sort(
      (a, b) => b.score - a.score || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0),
    );
}

export interface QueryVectors {
  words?: Float32Array;
  like?: Float32Array;
}

/** One store searched, with the filter its rows must match (its tree, the query's where terms). */
export interface Searched {
  store: Store;
  filter: FilterTerm[];
}

/** Each ranking's pool: four times the limit, at least 100. */
export const poolFor = (limit: number): number => Math.max(4 * limit, 100);

/**
 * The store queries a query ranks by, in fusion order: for words the image vector, the text
 * vector and the full text; for an image, its image vector. No filter set.
 */
export function rankingQueries(words: string, vectors: QueryVectors, limit: number): StoreQuery[] {
  const queries: StoreQuery[] = [];
  if (vectors.words) {
    const value = vectors.words;
    queries.push(
      { vector: { column: "imageVec", value }, limit },
      { vector: { column: "textVec", value }, limit },
      { text: words, limit },
    );
  }
  if (vectors.like) {
    queries.push({ vector: { column: "imageVec", value: vectors.like }, limit });
  }
  return queries;
}

/**
 * One ranking's answers from several stores, merged by the ranking's own score, best first; ties
 * keep the earlier store first. A single list is returned unchanged.
 */
export function mergeByScore(lists: Hit[][]): Hit[] {
  if (lists.length === 1) return lists[0] as Hit[];
  return lists.flat().sort((a, b) => b.score - a.score);
}

/**
 * A store's filter with each `<` and `>` term on a version field resolved to the values its rows
 * (under the other terms) hold on the asked side, in version order ("2" before "10").
 */
async function ordered(s: Searched, fields: Fields): Promise<FilterTerm[]> {
  return resolveOrdered(s.filter, fields, async (field, others) => {
    const rows = await s.store.query({ filter: others, limit: Number.MAX_SAFE_INTEGER });
    const values = rows.map(({ row }) => row.fields[field]);
    return values.filter((v): v is string => typeof v === "string");
  });
}

/**
 * The shipped ranking: each ranking asked of every store, merged across stores by its own score,
 * then fused once. With no ranking, every store's filtered rows, local first.
 */
export async function rankAcross(
  asked: Searched[],
  q: { words?: string; limit: number },
  vectors: QueryVectors,
  fields: Fields,
): Promise<Hit[]> {
  const searched = await Promise.all(
    asked.map(async (s) => ({ ...s, filter: await ordered(s, fields) })),
  );
  const rankings = rankingQueries(q.words?.trim() ?? "", vectors, poolFor(q.limit));
  if (rankings.length === 0) {
    const rows = await Promise.all(
      searched.map((s) => s.store.query({ filter: s.filter, limit: Number.MAX_SAFE_INTEGER })),
    );
    return rows.flat();
  }
  const merged = await Promise.all(
    rankings.map(async (r) =>
      mergeByScore(
        await Promise.all(searched.map((s) => s.store.query({ ...r, filter: s.filter }))),
      ),
    ),
  );
  return merged.length === 1 ? bestViewPerDocument(merged[0] as Hit[]) : rrf(merged);
}

export interface SearchIndexOptions {
  /** The store folder; it holds `write.lock`. */
  dir: string;
  embedder: Embedder;
  source: Source;
  /** The collection's field declaration. */
  fields: Fields;
  /** The key of the rows this index keeps; any string, such as `treeKey(folder)`. */
  tree: string;
  /** An already open store; otherwise LanceDB is opened at `dir`. */
  store?: Store;
  platform?: LanceStoreOptions["platform"];
  importLance?: LanceStoreOptions["importLance"];
  /** How long `index()` waits for another writer; queries never wait. */
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
}

export class SearchIndex {
  readonly dir: string;
  readonly tree: string;
  readonly store: Store;
  private readonly o: SearchIndexOptions;

  private constructor(o: SearchIndexOptions, store: Store) {
    this.o = o;
    this.dir = o.dir;
    this.tree = o.tree;
    this.store = store;
  }

  /** Opens without writing. Refuses on darwin-x64 before LanceDB is imported. */
  static async open(o: SearchIndexOptions): Promise<SearchIndex> {
    const store =
      o.store ??
      (await LanceStore.open(o.dir, {
        embedder: o.embedder,
        fields: o.fields,
        platform: o.platform,
        importLance: o.importLance,
      }));
    return new SearchIndex(o, store);
  }

  private async refreshUnder(
    lock: WriteLock,
    before?: (store: Store) => Promise<void>,
  ): Promise<RefreshStats> {
    try {
      if (before) await before(this.store);
      const stats = await refreshTree({
        store: this.store,
        embedder: this.o.embedder,
        source: this.o.source,
        fields: this.o.fields,
        tree: this.tree,
        onProgress: this.o.onProgress,
      });
      // One optimize per batch, under the lock.
      if (stats.written + stats.removed > 0) await this.store.optimize();
      return stats;
    } finally {
      await lock.release();
    }
  }

  /** Brings the tree up to date unless another process holds the lock; never waits. */
  async refresh(): Promise<{ fresh: boolean; stats?: RefreshStats }> {
    const lock = await tryAcquireWriteLock(this.dir);
    if (!lock) return { fresh: false };
    return { fresh: true, stats: await this.refreshUnder(lock) };
  }

  /**
   * The writer's path (`search index`): waits its turn for the lock, then refreshes. `before`
   * runs under the same lock first (a rebuild records its embedder there, so no concurrent
   * refresh sees the record missing).
   */
  async index(options: { before?: (store: Store) => Promise<void> } = {}): Promise<RefreshStats> {
    const lock = await acquireWriteLock(this.dir, { timeoutMs: this.o.lockTimeoutMs });
    return this.refreshUnder(lock, options.before);
  }

  async find(q: FindOptions): Promise<FindResult> {
    const filter: FilterTerm[] = [
      ...(q.where === undefined ? [] : parseWhere(q.where, this.o.fields)),
      ...checkTerms(q.filter ?? [], this.o.fields),
    ];
    const limit = q.limit ?? 20;
    const { fresh } = await this.refresh();
    if (!q.allTrees) filter.push({ field: "tree", op: "=", value: this.tree });

    const words = q.words?.trim() ?? "";
    const vec = words !== "" ? (await this.o.embedder.embedTexts([words]))[0] : undefined;
    const ranked = await rankAcross(
      [{ store: this.store, filter }],
      { words, limit },
      vec ? { words: vec } : {},
      this.o.fields,
    );
    const hits = bestViewPerDocument(ranked) // one row per document already after fusion
      .slice(0, limit)
      .map(
        ({ row, score }, i): FindHit => ({
          id: row.id,
          uri: row.uri,
          rank: i + 1,
          score,
          path: row.path,
          view: row.view,
          fields: row.fields,
          ...(row.text !== undefined && { text: row.text }),
        }),
      );
    return { hits, fresh, builtFrom: await this.store.builtFrom(this.tree) };
  }

  close(): void {
    (this.store as { close?: () => void }).close?.();
  }
}
