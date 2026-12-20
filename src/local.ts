/**
 * The local backend of the index contract: the existing embedders and stores behind `Index`, the
 * write lock taken inside `sync`, so no caller coordinates writers. Rows of a collection are keyed
 * by document id: the engine's `path` for a document is its id.
 */
import type {
  EmbedderIdentity,
  Example,
  FindQuery,
  FindResult,
  HeldViewsRequest,
  HeldViewsResult,
  Index,
  IndexDescription,
} from "./contract.ts";
import type {
  IndexHit,
  IndexStatus,
  PendingResult,
  RankRequest,
  RankResult,
  Signal,
  SignalName,
  SyncContent,
  SyncRequest,
  SyncResult,
} from "./contract.ts";
import { fromBase64 } from "./contract.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  bestViewPerDocument,
  documentOf,
  outliers,
  poolFor,
  rankAcross,
  rankedLists,
  rankingQueries,
  rrf,
  SearchIndex,
  startOver,
  storedImageVector,
  type QueryVectors,
  type SearchIndexOptions,
} from "./find.ts";
import { embedderKey, pendingWork, TEXT_VIEW, refreshTree, staleDocuments } from "./indexer.ts";
import { acquireWriteLock } from "./lock.ts";
import { openStore, type StoreSpec } from "./open-store.ts";
import {
  documentText,
  sha256Hex,
  type LoadedDocument,
  type Source,
  type SourceDocument,
} from "./source.ts";
import type { Fields, Hit, Store } from "./store.ts";
import { checkTerms, parseWhere } from "./where.ts";

export interface LocalIndexOptions {
  /** The backend's folder: it holds the write lock, and the LanceDB store unless `store` says otherwise. */
  dir: string;
  /** The collection's key, chosen by the caller; "default" when absent. */
  collection?: string;
  embedder: Embedder;
  fields: Fields;
  /** Where the rows live: a StoreSpec for openStore (default { dir }), or an open Store. */
  store?: StoreSpec | Store;
  /** When given, find refreshes the collection from it first, never waiting for another writer. */
  source?: Source;
  readOnly?: boolean;
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  platform?: SearchIndexOptions["platform"];
  importLance?: SearchIndexOptions["importLance"];
}

export type OpenIndexOptions = { backend: "local" } & LocalIndexOptions;

export async function openIndex(o: OpenIndexOptions): Promise<Index> {
  const backend = (o as { backend?: unknown }).backend;
  if (backend === "local") return LocalIndex.open(o);
  throw new GroveIndexError("invalid_input", `Unknown index backend ${JSON.stringify(backend)}.`, {
    details: { backend },
  });
}

const isStore = (s: StoreSpec | Store): s is Store =>
  typeof (s as Store).query === "function" && typeof (s as Store).sources === "function";

const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

export class LocalIndex implements Index {
  readonly backend = "local";
  readonly collection: string;
  private readonly o: LocalIndexOptions;
  private readonly store: Store;
  private engine!: SearchIndex;
  private listed = new Map<string, SourceDocument>();

  private constructor(o: LocalIndexOptions, store: Store) {
    this.o = o;
    this.collection = o.collection ?? "default";
    this.store = store;
    const source = o.source;
    const wrapped: Source = {
      list: async () => {
        if (source === undefined) return [];
        const docs = await source.list();
        this.listed = new Map(docs.map((d) => [d.id, d]));
        return docs.map((d) => ({ ...d, path: d.id }));
      },
      load: async (doc) => {
        const original = this.listed.get(doc.id);
        if (source === undefined || original === undefined) {
          throw invalid(`The source did not list "${doc.id}".`, { id: doc.id });
        }
        return source.load(original);
      },
      ...(source?.head && { head: () => source.head!() }),
      ...(source?.changedSince && { changedSince: (c: string) => source.changedSince!(c) }),
      ...(source?.clean && { clean: () => source.clean!() }),
    };
    this.wrapped = wrapped;
  }
  private readonly wrapped: Source;

  static async open(o: LocalIndexOptions): Promise<LocalIndex> {
    const spec = o.store ?? { dir: o.dir };
    const store = isStore(spec)
      ? spec
      : await openStore(spec, {
          embedder: o.embedder,
          fields: o.fields,
          platform: o.platform,
          importLance: o.importLance,
        });
    const index = new LocalIndex(o, store);
    index.engine = await SearchIndex.open({
      dir: o.dir,
      embedder: o.embedder,
      source: index.wrapped,
      fields: o.fields,
      tree: index.collection,
      store,
      platform: o.platform,
      importLance: o.importLance,
      lockTimeoutMs: o.lockTimeoutMs,
      onProgress: o.onProgress,
      readOnly: o.readOnly,
    });
    return index;
  }

  private identity(): EmbedderIdentity {
    const e = this.o.embedder;
    return { id: e.id, revision: e.revision, dimension: e.dimension, paid: e.paid === true };
  }

  async describe(): Promise<IndexDescription> {
    return {
      backend: "local",
      collection: this.collection,
      embedder: this.identity(),
      fields: { ...this.o.fields },
    };
  }

  private documents(req: SyncRequest): SourceDocument[] {
    const seen = new Set<string>();
    for (const d of req.documents) {
      if (seen.has(d.id)) throw invalid(`Document id "${d.id}" is listed twice.`, { id: d.id });
      seen.add(d.id);
    }
    return req.documents.map((d) => ({
      id: d.id,
      uri: d.uri,
      path: d.id,
      size: d.size,
      mtimeMs: d.mtimeMs,
      ...(d.text !== undefined && { text: d.text }),
      ...(d.fields !== undefined && { fields: d.fields }),
    }));
  }

  private pushed(req: SyncRequest, docs: SourceDocument[], withImages: boolean): Source {
    const content = new Map(req.documents.map((d) => [d.id, d.content]));
    return {
      list: async () => docs,
      head: async () => req.head ?? "",
      load: async (doc): Promise<LoadedDocument> => {
        const c = content.get(doc.id);
        if (c === undefined) throw invalid(`No content was sent for "${doc.id}".`, { id: doc.id });
        return {
          bytes: new Uint8Array(),
          sha256: c.sha256,
          views: c.views.map((v) => ({
            view: v.view,
            sha256: v.sha256,
            image: withImages && v.image !== undefined ? fromBase64(v.image) : new Uint8Array(),
          })),
        };
      },
    };
  }

  async sync(req: SyncRequest): Promise<SyncResult> {
    if (this.o.readOnly) {
      throw invalid("This index is read-only and never writes.");
    }
    const docs = this.documents(req);
    this.checkVectors(req);
    if (!req.rebuild) await this.engine.assertSameEmbedder();
    const lock = await acquireWriteLock(this.o.dir, { timeoutMs: this.o.lockTimeoutMs });
    try {
      if (req.rebuild) await startOver(this.store, this.o.embedder, this.collection);
      await this.cacheSent(req, docs);
      const known = new Map((await this.store.sources(this.collection)).map((s) => [s.path, s]));
      const stale = staleDocuments(known, docs, this.o.fields);
      const contents = new Map(req.documents.map((d) => [d.id, d.content]));
      const needed = stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
      await this.requireVectors(stale, contents, known);
      const stats = await refreshTree({
        store: this.store,
        embedder: this.o.embedder,
        source: this.pushed(req, docs, true),
        fields: this.o.fields,
        tree: this.collection,
        onProgress: this.o.onProgress,
        skip: new Set(needed),
        recordBuiltFrom: needed.length === 0,
      });
      if (needed.length === 0) {
        await this.store.recordBuiltFrom(this.collection, {
          head: req.head ?? "",
          at: new Date().toISOString(),
        });
      }
      if (stats.written + stats.removed > 0) await this.store.optimize();
      return {
        needed,
        written: stats.written,
        removed: stats.removed,
        embeddedImages: stats.embeddedImages,
        embeddedTexts: stats.embeddedTexts,
      };
    } finally {
      await lock.release();
    }
  }

  private checkVectors(req: SyncRequest): void {
    const { id, revision, dimension } = this.o.embedder;
    const sent = req.documents.some(
      (d) =>
        d.content?.textVector !== undefined || d.content?.views.some((v) => v.vector !== undefined),
    );
    if (!sent) return;
    if (req.vectorsBy?.id !== id || req.vectorsBy?.revision !== revision) {
      throw new GroveIndexError(
        "embedder_changed",
        `The request's vectors were made by a different embedder than this index's "${id}".`,
        { details: { expected: { id, revision }, got: req.vectorsBy ?? null } },
      );
    }
    const bad = (vec: number[]) =>
      !Array.isArray(vec) || vec.length !== dimension || !vec.every(Number.isFinite);
    for (const d of req.documents) {
      if (d.content?.textVector !== undefined && bad(d.content.textVector)) {
        throw invalid(
          `Document "${d.id}" has a text vector that is not ${dimension} finite numbers.`,
          {
            id: d.id,
            view: TEXT_VIEW,
          },
        );
      }
      for (const v of d.content?.views ?? []) {
        if (v.vector !== undefined && bad(v.vector)) {
          throw invalid(
            `Document "${d.id}" view "${v.view}" has a vector that is not ${dimension} finite numbers.`,
            {
              id: d.id,
              view: v.view,
            },
          );
        }
      }
    }
  }

  private async cacheSent(req: SyncRequest, docs: SourceDocument[]): Promise<void> {
    const byId = new Map(docs.map((d) => [d.id, d]));
    const rows: { sha256: string; view: string; vec: Float32Array }[] = [];
    for (const d of req.documents) {
      const doc = byId.get(d.id);
      if (d.content === undefined || doc === undefined) continue;
      for (const v of d.content.views) {
        if (v.vector !== undefined) {
          rows.push({ sha256: v.sha256, view: "", vec: Float32Array.from(v.vector) });
        }
      }
      if (d.content.textVector !== undefined) {
        rows.push({
          sha256: sha256Hex(documentText(doc, this.o.fields)),
          view: TEXT_VIEW,
          vec: Float32Array.from(d.content.textVector),
        });
      }
    }
    if (rows.length > 0) await this.store.cacheVectors(embedderKey(this.o.embedder), rows);
  }

  async heldViews(req: HeldViewsRequest): Promise<HeldViewsResult> {
    if (!req || !Array.isArray(req.views) || !req.views.every((h) => typeof h === "string")) {
      throw invalid("heldViews needs views: an array of view content hashes.");
    }
    const hashes = [...new Set(req.views)];
    const hits = await this.store.cachedVectors(
      embedderKey(this.o.embedder),
      hashes.map((sha256) => ({ sha256, view: "" })),
    );
    const held = new Set(hits.map((h) => h.sha256));
    return { views: hashes.filter((h) => held.has(h)) };
  }

  private async requireVectors(
    stale: SourceDocument[],
    contents: Map<string, SyncContent | undefined>,
    known: Map<string, { sha256: string; meta: string }>,
  ): Promise<void> {
    const ek = embedderKey(this.o.embedder);
    for (const d of stale) {
      const c = contents.get(d.id);
      if (c === undefined) continue;
      const was = known.get(d.path);
      if (was?.sha256 === c.sha256) continue;
      for (const v of c.views) {
        if (v.image !== undefined) continue;
        const [hit] = await this.store.cachedVectors(ek, [{ sha256: v.sha256, view: "" }]);
        if (!hit) {
          throw invalid(`Document "${d.id}" view "${v.view}" has no image and no cached vector.`, {
            id: d.id,
            view: v.view,
          });
        }
      }
    }
  }

  async pending(req: SyncRequest): Promise<PendingResult> {
    const docs = this.documents(req);
    if (!req.rebuild) await this.engine.assertSameEmbedder();
    const known = new Map(
      (req.rebuild ? [] : await this.store.sources(this.collection)).map((s) => [s.path, s]),
    );
    const stale = staleDocuments(known, docs, this.o.fields);
    const contents = new Map(req.documents.map((d) => [d.id, d.content]));
    const needed = stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
    if (needed.length > 0) return { needed, images: 0, texts: 0, fingerprint: "" };
    const work = await pendingWork({
      store: this.store,
      embedder: this.o.embedder,
      source: this.pushed(req, docs, false),
      fields: this.o.fields,
      tree: this.collection,
      ...(req.rebuild !== undefined && { rebuild: req.rebuild }),
    });
    return { needed: [], images: work.images, texts: work.texts, fingerprint: work.fingerprint };
  }

  private async fresh(): Promise<boolean> {
    if (this.o.source === undefined) {
      return (await this.store.builtFrom(this.collection)) !== undefined;
    }
    if (this.o.embedder.paid === true && !this.o.readOnly) return false;
    return (await this.engine.refresh()).fresh;
  }

  private async vectorOf(ex: Example): Promise<Float32Array | null> {
    if ("vector" in ex) {
      const v = ex.vector;
      if (
        !Array.isArray(v) ||
        v.length !== this.o.embedder.dimension ||
        !v.every((x) => typeof x === "number" && Number.isFinite(x))
      ) {
        throw invalid(`A vector example needs ${this.o.embedder.dimension} finite numbers.`, {
          dimension: this.o.embedder.dimension,
        });
      }
      return Float32Array.from(v);
    }
    if ("image" in ex) {
      const bytes = fromBase64(ex.image);
      if (this.o.embedder.paid !== true) {
        return (await this.o.embedder.embedImages([bytes]))[0] as Float32Array;
      }
      return (await storedImageVector([this.engine], bytes)) ?? null;
    }
    const field = "id" in ex ? "id" : "uri";
    const value = "id" in ex ? ex.id : ex.uri;
    const found = await this.store.query({
      filter: [
        { field: "tree", op: "=", value: this.collection },
        { field, op: "=", value },
      ],
      limit: 50,
    });
    return found.find((h) => h.row.imageVec)?.row.imageVec ?? null;
  }

  async exampleVector(ex: Example): Promise<number[] | null> {
    const vec = await this.vectorOf(ex);
    return vec === null ? null : Array.from(vec);
  }

  async find(q: FindQuery): Promise<FindResult> {
    const fields = this.o.fields;
    const terms = [
      ...(q.where === undefined ? [] : parseWhere(q.where, fields)),
      ...checkTerms(q.filter ?? [], fields),
      { field: "tree", op: "=" as const, value: this.collection },
    ];
    const examples = q.like === undefined ? [] : [q.like].flat();
    const limit = q.limit ?? 20;
    await this.engine.assertSameEmbedder({ sameTablesOnly: true });
    const fresh = await this.fresh();
    const builtFrom = (await this.store.builtFrom(this.collection)) ?? null;
    const paid = this.o.embedder.paid === true;

    const words = q.words?.trim() ?? "";
    const wordsVec =
      words !== "" && !paid
        ? ((await this.o.embedder.embedTexts([words]))[0] as Float32Array)
        : undefined;
    const exampleVecs: Float32Array[] = [];
    for (const ex of examples) {
      const vec = await this.vectorOf(ex);
      if (vec === null) {
        if ("image" in ex && paid) {
          throw new GroveIndexError(
            "invalid_input",
            "This image is not in the index, and a paid embedder embeds nothing for a query.",
            {
              details: {
                sha256: sha256Hex(fromBase64(ex.image)),
                reason: "not_indexed",
              },
            },
          );
        }
        throw invalid(`No indexed image for ${JSON.stringify(ex)}.`, { example: ex });
      }
      exampleVecs.push(vec);
    }

    const pool = poolFor(limit);
    const queries = rankingQueries(words, wordsVec ? { words: wordsVec } : {}, pool);
    const names: { signal: SignalName; example?: number }[] = queries.map((_, i) => ({
      signal: wordsVec
        ? (["words-image", "words-text", "words-fulltext"] as const)[i]!
        : "words-fulltext",
    }));
    for (const [i, value] of exampleVecs.entries()) {
      const vectors: QueryVectors = { like: value };
      queries.push(...rankingQueries("", vectors, pool));
      names.push({ signal: "example", example: i });
    }

    const asked = [{ store: this.store, filter: terms }];
    let ranked: Hit[];
    const signals = new Map<string, Signal[]>();
    if (queries.length === 0) {
      const rows = await rankAcross(asked, { limit }, {}, fields);
      ranked = bestViewPerDocument(rows).map((h) => ({ row: h.row, score: 0 }));
    } else {
      const lists = await rankedLists(asked, queries, fields);
      ranked = lists.length === 1 ? bestViewPerDocument(lists[0] as Hit[]) : rrf(lists);
      lists.forEach((list, li) => {
        const name = names[li] as { signal: SignalName; example?: number };
        bestViewPerDocument(list).forEach((h, i) => {
          const doc = documentOf(h);
          const signal: Signal = { signal: name.signal, rank: i + 1, score: h.score };
          if (name.example !== undefined) signal.example = name.example;
          signals.set(doc, [...(signals.get(doc) ?? []), signal]);
        });
      });
    }
    const hits = bestViewPerDocument(ranked)
      .slice(0, limit)
      .map(({ row, score }, i): IndexHit => {
        const hit: IndexHit = {
          collection: this.collection,
          id: row.id,
          uri: row.uri,
          rank: i + 1,
          score,
          view: row.view,
          fields: { ...row.fields },
          signals: signals.get(documentOf({ row, score })) ?? [],
        };
        if (row.text !== undefined) hit.text = row.text;
        return hit;
      });
    return {
      hits,
      fresh,
      indexes: [{ collection: this.collection, backend: "local", fresh, builtFrom }],
    };
  }

  async rank(req: RankRequest): Promise<RankResult> {
    const r = await outliers([this.engine], req.ids);
    return {
      members: r.members,
      ranking: r.ranking.map((m) => ({ id: m.id, distance: m.distance })),
    };
  }

  async status(): Promise<IndexStatus> {
    const engine = await this.engine.status();
    const recorded = engine.recordedEmbedder;
    return {
      collection: this.collection,
      backend: "local",
      embedder: this.identity(),
      recordedEmbedder:
        recorded === null
          ? null
          : { id: recorded.id, revision: recorded.revision, dimension: recorded.dimension },
      documents: engine.files,
      builtFrom: engine.builtFrom,
      fresh: this.o.source === undefined ? engine.builtFrom !== null : engine.fresh,
    };
  }

  async localPaths(ids: string[]): Promise<Record<string, string>> {
    if (this.o.source === undefined) return {};
    const wanted = new Set(ids);
    const out: Record<string, string> = {};
    for (const d of await this.o.source.list()) if (wanted.has(d.id)) out[d.id] = d.path;
    return out;
  }

  close(): void {
    this.engine.close();
  }
}
