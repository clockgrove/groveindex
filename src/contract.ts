/**
 * The one index contract every caller codes against. A backend implements `Index`; everything
 * it takes and returns is plain data that survives a JSON round trip.
 */
import { GroveIndexError } from "./errors.ts";
import { poolFor, RRF_K } from "./find.ts";
import { type Source, type SourceDocument, sha256Hex } from "./source.ts";
import type { BuiltFrom, FieldValue, Fields, FilterTerm } from "./store.ts";

/** Which embedder built the vectors. */
export interface EmbedderIdentity {
  id: string;
  revision: string;
  dimension: number;
  paid: boolean;
}

/** What an index is: its backend, collection, embedder and declared fields. */
export interface IndexDescription {
  backend: string;
  collection: string;
  embedder: EmbedderIdentity;
  fields: Fields;
}

/** A stored document by id or URI, an image's encoded bytes as base64, or a vector. */
export type Example = { id: string } | { uri: string } | { image: string } | { vector: number[] };

/**
 * A document's content hash and views; `image` is base64 and is sent only to sync, never to pending.
 * A caller that embedded a view sends its `vector` instead of the image, and may send `textVector`,
 * the vector of the document's text as the index composes it. A view may be sent as its `sha256` and
 * `mediaType` alone, for a server with a blob source to read.
 */
export interface SyncContent {
  sha256: string;
  views: {
    view: string;
    sha256: string;
    mediaType?: string;
    image?: string;
    vector?: number[];
  }[];
  textVector?: number[];
}

/** A listed document; `content` is present only once the backend asked for it. */
export interface SyncDocument {
  id: string;
  uri: string;
  size: number;
  mtimeMs: number;
  text?: string;
  fields?: Record<string, FieldValue>;
  content?: SyncContent;
}

export interface SyncRequest {
  documents: SyncDocument[];
  head?: string;
  rebuild?: boolean;
  /** The embedder that made any vectors in the request. */
  vectorsBy?: { id: string; revision: string };
}

/** View content hashes. */
export interface HeldViewsRequest {
  views: string[];
}

/** The requested hashes whose image vectors the index already holds, in request order. */
export interface HeldViewsResult {
  views: string[];
}

/** `needed` lists the ids whose content the backend still wants. */
export interface SyncResult {
  needed: string[];
  written: number;
  removed: number;
  embeddedImages: number;
  embeddedTexts: number;
}

/** The work a sync would do, counted without embedding anything. */
export interface PendingResult {
  needed: string[];
  images: number;
  texts: number;
  fingerprint: string;
}

export interface FindQuery {
  words?: string;
  like?: Example | Example[];
  where?: string | string[];
  filter?: FilterTerm[];
  limit?: number;
}

export type SignalName = "words-image" | "words-text" | "words-fulltext" | "example";

/** One ranking that placed a hit; `example` is the example's position in `like`. */
export interface Signal {
  signal: SignalName;
  example?: number;
  rank: number;
  score: number;
}

export interface IndexHit {
  collection: string;
  id: string;
  uri: string;
  rank: number;
  score: number;
  view: string;
  fields: Record<string, FieldValue>;
  text?: string;
  signals: Signal[];
}

export interface IndexFreshness {
  collection: string;
  backend: string;
  fresh: boolean;
  builtFrom: BuiltFrom | null;
}

export interface FindResult {
  hits: IndexHit[];
  fresh: boolean;
  indexes: IndexFreshness[];
}

export interface RankRequest {
  ids: string[];
}

export interface RankResult {
  members: number;
  ranking: { id: string; distance: number }[];
}

export interface IndexStatus {
  collection: string;
  backend: string;
  embedder: EmbedderIdentity;
  recordedEmbedder: { id: string; revision: string; dimension: number } | null;
  documents: number;
  builtFrom: BuiltFrom | null;
  fresh: boolean;
}

export interface Index {
  describe(): Promise<IndexDescription>;
  sync(request: SyncRequest): Promise<SyncResult>;
  pending(request: SyncRequest): Promise<PendingResult>;
  /** Which of the given view hashes this index already holds image vectors for, so they need not be sent. */
  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult>;
  find(query: FindQuery): Promise<FindResult>;
  /** The vector an example ranks by, or null when this index has no such document (or, under a paid embedder, no such image). */
  exampleVector(example: Example): Promise<number[] | null>;
  /** Every listed document ranked by its stored vector, most distant first, uncut; an unindexed id is skipped. */
  rank(request: RankRequest): Promise<RankResult>;
  status(): Promise<IndexStatus>;
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

const signalKey = (s: Signal): string => `${s.signal}:${s.example ?? ""}`;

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
  "words-text": 1,
  "words-fulltext": 2,
  example: 3,
};

/** One query across several indexes, each any implementation; their rankings fuse per signal. */
export async function findAcross(indexes: Index[], query: FindQuery): Promise<FindResult> {
  const [first] = indexes;
  if (first === undefined) return { hits: [], fresh: true, indexes: [] };
  if (indexes.length === 1) return first.find(query);

  const described = await Promise.all(indexes.map((i) => i.describe()));
  const base = described[0]?.embedder;
  for (const d of described) {
    if (
      base !== undefined &&
      (d.embedder.id !== base.id || d.embedder.revision !== base.revision)
    ) {
      throw new GroveIndexError(
        "embedder_changed",
        `The indexes were built by different embedders: ${base.id}@${base.revision} and ${d.embedder.id}@${d.embedder.revision}.`,
        { details: { embedders: described.map((x) => `${x.embedder.id}@${x.embedder.revision}`) } },
      );
    }
  }

  const examples = query.like === undefined ? [] : [query.like].flat();
  const resolved: Example[] = [];
  for (const example of examples) {
    if ("vector" in example) {
      resolved.push(example);
      continue;
    }
    let vector: number[] | null = null;
    for (const index of indexes) {
      vector = await index.exampleVector(example);
      if (vector !== null) break;
    }
    if (vector === null) {
      throw new GroveIndexError(
        "invalid_input",
        `No indexed image for ${JSON.stringify(example)}.`,
        {
          details: { example },
        },
      );
    }
    resolved.push({ vector });
  }

  const limit = query.limit ?? 20;
  const results = await Promise.all(
    indexes.map((i) =>
      i.find({
        ...query,
        like: resolved.length === 0 ? undefined : resolved,
        limit: poolFor(limit),
      }),
    ),
  );
  const fresh = results.every((r) => r.fresh);
  const freshness = results.flatMap((r) => r.indexes);

  const all = results.flatMap((r) => r.hits);
  if (!all.some((h) => h.signals.length > 0)) {
    const hits = all.slice(0, limit).map((h, i) => ({ ...h, rank: i + 1, signals: [] }));
    return { hits, fresh, indexes: freshness };
  }

  const keys = new Map<string, Signal>();
  for (const h of all) for (const s of h.signals) keys.set(signalKey(s), s);
  const ordered = [...keys.values()].sort(
    (a, b) =>
      SIGNAL_ORDER[a.signal] - SIGNAL_ORDER[b.signal] || (a.example ?? 0) - (b.example ?? 0),
  );
  const lists = ordered.map((key) => {
    const carrying: { hit: IndexHit; signal: Signal }[] = [];
    for (const h of all) {
      const signal = h.signals.find((s) => signalKey(s) === signalKey(key));
      if (signal !== undefined) carrying.push({ hit: h, signal });
    }
    carrying.sort((a, b) => b.signal.score - a.signal.score);
    return carrying.map(({ hit, signal }, i) => ({
      ...hit,
      signals: [{ ...signal, rank: i + 1 }],
    }));
  });
  return { hits: fuseHits(lists).slice(0, limit), fresh, indexes: freshness };
}

/** The source document a sync entry describes: what both the server and a caller compose its text from. */
export function sourceDocument(d: SyncDocument): SourceDocument {
  return {
    id: d.id,
    uri: d.uri,
    path: d.id,
    size: d.size,
    mtimeMs: d.mtimeMs,
    ...(d.text !== undefined && { text: d.text }),
    ...(d.fields !== undefined && { fields: d.fields }),
  };
}

function listing(docs: SourceDocument[]): SyncDocument[] {
  return docs.map((d) => {
    const entry: SyncDocument = { id: d.id, uri: d.uri, size: d.size, mtimeMs: d.mtimeMs };
    if (d.text !== undefined) entry.text = d.text;
    if (d.fields !== undefined) entry.fields = d.fields;
    return entry;
  });
}

/** Syncs a source: lists it, then loads and sends only the documents the backend asks for. */
export async function syncSource(
  index: Index,
  source: Source,
  o: { rebuild?: boolean; batch?: number } = {},
): Promise<SyncResult> {
  if ((await source.clean?.()) === false) {
    throw new GroveIndexError(
      "source_unclean",
      "The source has uncommitted changes, so an index built from it would not match any commit.",
      { hint: "Commit or stash the changes, then index again." },
    );
  }
  const docs = await source.list();
  const head = await source.head?.();
  const documents = listing(docs);
  const byId = new Map(docs.map((d) => [d.id, d]));
  const batch = Math.max(1, o.batch ?? 64);

  const first: SyncRequest = { documents };
  if (head !== undefined) first.head = head;
  if (o.rebuild !== undefined) first.rebuild = o.rebuild;
  let result = await index.sync(first);
  const total: SyncResult = { ...result };

  while (result.needed.length > 0) {
    const ids = result.needed.slice(0, batch);
    const content = new Map<string, SyncContent>();
    for (const id of ids) {
      const doc = byId.get(id);
      if (doc === undefined) {
        throw new GroveIndexError(
          "invalid_input",
          `The index asked for "${id}", which the source did not list.`,
          {
            details: { id },
          },
        );
      }
      const loaded = await source.load(doc);
      content.set(id, {
        sha256: (loaded as { sha256?: string }).sha256 ?? sha256Hex(loaded.bytes),
        views: loaded.views.map((v) => ({
          view: v.view,
          sha256: v.sha256 ?? sha256Hex(v.image),
          image: toBase64(v.image),
        })),
      });
    }
    const request: SyncRequest = {
      documents: documents.map((d) => {
        const c = content.get(d.id);
        return c === undefined ? d : { ...d, content: c };
      }),
    };
    if (head !== undefined) request.head = head;
    result = await index.sync(request);
    total.written += result.written;
    total.removed += result.removed;
    total.embeddedImages += result.embeddedImages;
    total.embeddedTexts += result.embeddedTexts;
    if (ids.every((id) => result.needed.includes(id))) {
      throw new GroveIndexError(
        "invalid_input",
        "The index asked again for content it was just given.",
        {
          details: { ids },
        },
      );
    }
  }
  return { ...total, needed: result.needed };
}

/** Counts a source's pending work: sends hashes and view names, never image bytes. */
export async function pendingSource(
  index: Index,
  source: Source,
  o: { rebuild?: boolean } = {},
): Promise<PendingResult> {
  const docs = await source.list();
  const documents = listing(docs);
  const request: SyncRequest = { documents };
  if (o.rebuild !== undefined) request.rebuild = o.rebuild;
  const first = await index.pending(request);
  if (first.needed.length === 0) return first;

  const needed = new Set(first.needed);
  const withContent: SyncDocument[] = [];
  for (const [i, doc] of docs.entries()) {
    const entry = documents[i] as SyncDocument;
    if (!needed.has(doc.id)) {
      withContent.push(entry);
      continue;
    }
    const loaded = await source.load(doc);
    withContent.push({
      ...entry,
      content: {
        sha256: (loaded as { sha256?: string }).sha256 ?? sha256Hex(loaded.bytes),
        views: loaded.views.map((v) => ({ view: v.view, sha256: v.sha256 ?? sha256Hex(v.image) })),
      },
    });
  }
  const second: SyncRequest = { documents: withContent };
  if (o.rebuild !== undefined) second.rebuild = o.rebuild;
  return index.pending(second);
}
