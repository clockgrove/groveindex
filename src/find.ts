/**
 * The search index of one tree: fresh before every query
 * unless another process holds the write lock, in which case the query answers at once from the
 * current table with `fresh: false` and writes nothing.
 */
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  embedderKey,
  embedderRecord,
  pendingWork,
  refreshTree,
  type PendingWork,
  type RefreshStats,
} from "./indexer.ts";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import { findOutliers, type Member, type RankedMember } from "./outliers.ts";
import { sha256Hex, type Source } from "./source.ts";
import { acquireWriteLock, tryAcquireWriteLock, type WriteLock } from "./lock.ts";
import type {
  BuiltFrom,
  EmbedderRecord,
  Fields,
  FilterTerm,
  Hit,
  Row,
  Store,
  StoreQuery,
} from "./store.ts";
import { checkTerms, parseWhere, resolveOrdered } from "./where.ts";

/** Reciprocal Rank Fusion's constant. */
export const RRF_K = 60;

export interface FindOptions {
  /**
   * A words query: fused image-vector, text-vector and full-text rankings; under a paid embedder
   * the full text alone, since a query embeds nothing.
   */
  words?: string;
  /** Documents like this one: a stored document by `id` or `uri`, or an image's bytes. */
  like?: { id: string } | { uri: string } | { image: Uint8Array };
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
  /** Every index searched was fresh. */
  fresh: boolean;
  /** The last index searched's: the shared store's when one is given. */
  builtFrom: BuiltFrom | undefined;
  /** Each index searched, in order. */
  stores: { tree: string; fresh: boolean; builtFrom: BuiltFrom | null }[];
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
 * vector and the full text (the full text alone without a words vector); for an image, its image
 * vector. No filter set.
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
  } else if (words !== "") {
    queries.push({ text: words, limit });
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
 * Each query asked of every store with that store's filter (version-ordered terms resolved), the
 * answers merged by the query's own score: one list per query, in order.
 */
export async function rankedLists(
  asked: Searched[],
  queries: StoreQuery[],
  fields: Fields,
): Promise<Hit[][]> {
  const searched = await Promise.all(
    asked.map(async (s) => ({ ...s, filter: await ordered(s, fields) })),
  );
  return Promise.all(
    queries.map(async (r) =>
      mergeByScore(
        await Promise.all(searched.map((s) => s.store.query({ ...r, filter: s.filter }))),
      ),
    ),
  );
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
  const rankings = rankingQueries(q.words?.trim() ?? "", vectors, poolFor(q.limit));
  if (rankings.length === 0) {
    const searched = await Promise.all(
      asked.map(async (s) => ({ ...s, filter: await ordered(s, fields) })),
    );
    const rows = await Promise.all(
      searched.map((s) => s.store.query({ filter: s.filter, limit: Number.MAX_SAFE_INTEGER })),
    );
    return rows.flat();
  }
  const merged = await rankedLists(asked, rankings, fields);
  return merged.length === 1 ? bestViewPerDocument(merged[0] as Hit[]) : rrf(merged);
}

/**
 * A rebuild's reset: the whole store when another embedder built it, else only this tree (other
 * trees sharing the store keep their rows); a paid embedder keeps its vector cache. Then the
 * embedder is recorded.
 */
export async function startOver(store: Store, embedder: Embedder, tree: string): Promise<void> {
  const keepVectors = embedder.paid === true;
  const built = await store.embedder();
  const current = embedderRecord(embedder);
  if (built && !sameEmbedder(built, current)) await store.reset({ keepVectors });
  else await store.resetTree(tree, { keepVectors });
  await store.recordEmbedder(current);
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
  /** Never writes: `refresh` reports freshness against `builtFrom` and `index` refuses. */
  readOnly?: boolean;
}

const sameEmbedder = (a: EmbedderRecord, b: EmbedderRecord): boolean =>
  a.id === b.id && a.revision === b.revision;

const embedderLabel = (r: Pick<EmbedderRecord, "id" | "revision">): string =>
  `${r.id}@${r.revision}`;

/**
 * Whether a shared store is fresh for its source: built at the source's head, or at a commit since
 * which nothing the source covers changed. A source that cannot answer `changedSince` leaves it
 * fresh only at its build commit.
 */
export async function sharedFresh(
  built: BuiltFrom | undefined,
  head: (() => Promise<string>) | undefined,
  changedSince: ((commit: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (built === undefined) return false;
  if (head !== undefined && built.head === (await head())) return true;
  return changedSince !== undefined && !(await changedSince(built.head));
}

/**
 * The stored image vector of these exact bytes, found by content hash: the vector cache first,
 * then the rows holding that hash. Embeds nothing; undefined when no index has it.
 */
export async function storedImageVector(
  indexes: SearchIndex[],
  bytes: Uint8Array,
  o: { allTrees?: boolean } = {},
): Promise<Float32Array | undefined> {
  const sha256 = sha256Hex(bytes);
  for (const ix of indexes) {
    const [cached] = await ix.store.cachedVectors(embedderKey(ix.embedder), [{ sha256, view: "" }]);
    if (cached) return cached.vec;
  }
  for (const ix of indexes) {
    const found = await ix.store.query({
      filter: [
        ...(o.allTrees ? [] : [{ field: "tree", op: "=" as const, value: ix.tree }]),
        { field: "sha256", op: "=", value: sha256 },
      ],
      limit: 50,
    });
    const vec = found.find((h) => h.row.imageVec)?.row.imageVec;
    if (vec) return vec;
  }
  return undefined;
}

/**
 * Every listed document ranked by its stored image vector, most distant first, uncut. Reads only:
 * it embeds nothing and refreshes nothing, so a member not indexed is skipped.
 */
export async function outliers(
  indexes: SearchIndex[],
  ids: string[],
): Promise<{ members: number; ranking: RankedMember[] }> {
  for (const ix of indexes) await ix.assertSameEmbedder();
  const members: Member[] = [];
  for (const id of new Set(ids)) {
    for (const ix of indexes) {
      const found = await ix.store.query({
        filter: [
          { field: "tree", op: "=", value: ix.tree },
          { field: "id", op: "=", value: id },
        ],
        limit: 50,
      });
      const vector = found.find((h) => h.row.imageVec)?.row.imageVec;
      if (vector) {
        members.push({ id, vector });
        break;
      }
    }
  }
  return { members: members.length, ranking: findOutliers(members) };
}

export class SearchIndex {
  readonly dir: string;
  readonly tree: string;
  readonly store: Store;
  readonly embedder: Embedder;
  private readonly o: SearchIndexOptions;

  private constructor(o: SearchIndexOptions, store: Store) {
    this.o = o;
    this.dir = o.dir;
    this.tree = o.tree;
    this.store = store;
    this.embedder = o.embedder;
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

  /** `recordHead`: record the source's head as built-from even when nothing changed (`index`). */
  private async refreshUnder(
    lock: WriteLock,
    before?: (store: Store) => Promise<void>,
    recordHead = false,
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
      if (recordHead) {
        const head = (await this.o.source.head?.()) ?? "";
        await this.store.recordBuiltFrom(this.tree, { head, at: new Date().toISOString() });
      }
      // One optimize per batch, under the lock.
      if (stats.written + stats.removed > 0) await this.store.optimize();
      return stats;
    } finally {
      await lock.release();
    }
  }

  private async sharedFreshness(): Promise<boolean> {
    const { source } = this.o;
    return sharedFresh(
      await this.store.builtFrom(this.tree),
      source.head && (() => source.head!()),
      source.changedSince && ((commit) => source.changedSince!(commit)),
    );
  }

  /**
   * Brings the tree up to date unless another process holds the lock; never waits. A read-only
   * index writes nothing and reports whether its store is fresh for its source.
   */
  async refresh(): Promise<{ fresh: boolean; stats?: RefreshStats }> {
    if (this.o.readOnly) return { fresh: await this.sharedFreshness() };
    const lock = await tryAcquireWriteLock(this.dir);
    if (!lock) return { fresh: false };
    return { fresh: true, stats: await this.refreshUnder(lock) };
  }

  /**
   * The writer's path (`search index`): waits its turn for the lock, then refreshes. A rebuild
   * resets the store and records its embedder under the lock first (a paid embedder keeps its
   * vector cache); `before` runs after that, under the same lock.
   */
  async index(
    options: { rebuild?: boolean; before?: (store: Store) => Promise<void> } = {},
  ): Promise<RefreshStats> {
    if (this.o.readOnly) {
      throw new GroveIndexError("invalid_input", "This index is read-only and never writes.", {
        hint: "Open it without readOnly to index.",
      });
    }
    if ((await this.o.source.clean?.()) === false) {
      throw new GroveIndexError(
        "source_unclean",
        "The source has uncommitted changes, so an index built from it would not match any commit.",
        { hint: "Commit or stash the changes, then index again." },
      );
    }
    if (!options.rebuild) await this.assertSameEmbedder();
    const lock = await acquireWriteLock(this.dir, { timeoutMs: this.o.lockTimeoutMs });
    const { rebuild, before } = options;
    return this.refreshUnder(
      lock,
      rebuild || before
        ? async (store) => {
            if (rebuild) await startOver(store, this.embedder, this.tree);
            await before?.(store);
          }
        : undefined,
      true,
    );
  }

  /**
   * One embedder per index: a store built by another embedder is rebuilt, never mixed. With
   * `sameTablesOnly`, a LanceDB store whose recorded embedder has another `id@revision` passes,
   * as that revision ranks in tables of its own; any change on a store without per-revision
   * tables still refuses.
   */
  async assertSameEmbedder(o: { sameTablesOnly?: boolean } = {}): Promise<void> {
    const built = await this.store.embedder();
    const current = embedderRecord(this.embedder);
    if (!built || sameEmbedder(built, current)) return;
    const ownTables =
      this.store instanceof LanceStore &&
      (built.id !== current.id || built.revision !== current.revision);
    if (o.sameTablesOnly && ownTables) return;
    throw new GroveIndexError(
      "embedder_changed",
      `The index at ${this.dir} was built by ${embedderLabel(built)} and this request uses ${embedderLabel(current)}.`,
      {
        hint: "Rebuild the index: index({ rebuild: true }).",
        details: { built, current },
      },
    );
  }

  async status(): Promise<{
    embedder: Pick<EmbedderRecord, "id" | "revision">;
    recordedEmbedder: EmbedderRecord | null;
    files: number;
    builtFrom: BuiltFrom | null;
    fresh: boolean;
  }> {
    const { id, revision } = this.embedder;
    const builtFrom = await this.store.builtFrom(this.tree);
    return {
      embedder: { id, revision },
      recordedEmbedder: (await this.store.embedder()) ?? null,
      files: (await this.store.sources(this.tree)).length,
      builtFrom: builtFrom ?? null,
      fresh: this.o.readOnly ? await this.sharedFreshness() : builtFrom !== undefined,
    };
  }

  /** What `index` would embed, counted without embedding or writing. */
  async pending(options: { rebuild?: boolean } = {}): Promise<PendingWork> {
    if (!options.rebuild) await this.assertSameEmbedder();
    return pendingWork({
      store: this.store,
      embedder: this.embedder,
      source: this.o.source,
      fields: this.o.fields,
      tree: this.tree,
      ...(options.rebuild !== undefined && { rebuild: options.rebuild }),
    });
  }

  outliers(ids: string[]): Promise<{ members: number; ranking: RankedMember[] }> {
    return outliers([this], ids);
  }

  private async likeVector(
    like: NonNullable<FindOptions["like"]>,
    indexes: SearchIndex[],
    allTrees: boolean,
  ): Promise<Float32Array> {
    if ("image" in like) {
      if (this.embedder.paid !== true) {
        return (await this.embedder.embedImages([like.image]))[0] as Float32Array;
      }
      const stored = await storedImageVector(indexes, like.image, { allTrees });
      if (stored) return stored;
      throw new GroveIndexError(
        "invalid_input",
        "This image is not in the index, and a paid embedder embeds nothing for a query.",
        { details: { sha256: sha256Hex(like.image), reason: "not_indexed" } },
      );
    }
    const field = "id" in like ? "id" : "uri";
    const value = "id" in like ? like.id : like.uri;
    for (const ix of indexes) {
      const found = await ix.store.query({
        filter: [
          ...(allTrees ? [] : [{ field: "tree", op: "=" as const, value: ix.tree }]),
          { field, op: "=", value },
        ],
        limit: 50,
      });
      const vec = found.find((h) => h.row.imageVec)?.row.imageVec;
      if (vec) return vec;
    }
    throw new GroveIndexError("invalid_input", `No indexed image for ${field} ${value}.`, {
      details: { [field]: value },
    });
  }

  /**
   * Ranks across this index and `also`, each rankings merged by score across the stores and fused
   * once. Writable indexes refresh first unless the embedder is paid, which embeds nothing: a paid
   * query answers from text and stored vectors and reports not fresh.
   */
  async find(q: FindOptions, o: { also?: SearchIndex[] } = {}): Promise<FindResult> {
    const indexes = [this, ...(o.also ?? [])];
    const terms: FilterTerm[] = [
      ...(q.where === undefined ? [] : parseWhere(q.where, this.o.fields)),
      ...checkTerms(q.filter ?? [], this.o.fields),
    ];
    const limit = q.limit ?? 20;
    // A lone LanceDB index keeps tables per embedder revision, so it refuses only a mismatch that
    // would rank in the same tables; indexes ranked together must all match.
    if (o.also?.length) for (const ix of indexes) await ix.assertSameEmbedder();
    else await this.assertSameEmbedder({ sameTablesOnly: true });
    const paid = this.embedder.paid === true;
    const stores: FindResult["stores"] = [];
    for (const ix of indexes) {
      const fresh = ix.o.readOnly || !paid ? (await ix.refresh()).fresh : false;
      stores.push({ tree: ix.tree, fresh, builtFrom: (await ix.store.builtFrom(ix.tree)) ?? null });
    }

    const words = q.words?.trim() ?? "";
    const vectors: QueryVectors = {};
    if (words !== "" && !paid) {
      vectors.words = (await this.embedder.embedTexts([words]))[0] as Float32Array;
    }
    if (q.like) vectors.like = await this.likeVector(q.like, indexes, q.allTrees === true);

    const ranked = await rankAcross(
      indexes.map((ix) => ({
        store: ix.store,
        filter: q.allTrees
          ? terms
          : [...terms, { field: "tree", op: "=" as const, value: ix.tree }],
      })),
      { words, limit },
      vectors,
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
    return {
      hits,
      fresh: stores.every((s) => s.fresh),
      builtFrom: stores[stores.length - 1]?.builtFrom ?? undefined,
      stores,
    };
  }

  close(): void {
    (this.store as { close?: () => void }).close?.();
  }
}
