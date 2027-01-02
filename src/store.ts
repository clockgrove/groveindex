/** The store interface: one place for the vector database vendor. */
import type { RemovalStatus } from "./removal.ts";
import type { LocalEndpoint } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import type { IndexFormat } from "./index-format.ts";
import type { Retention } from "./hosted/route.ts";
import type { Anchor, Source, ViewKind } from "./source.ts";

export type Scalar = string | number | boolean;

/** The type of one declared field. `version` is a string whose `<` and `>` order as versions. */
export type FieldType = "string" | "number" | "strings" | "version";

/** A collection's declaration: its field names and their types. */
export type Fields = Readonly<Record<string, FieldType>>;

export type FieldValue = string | number | string[];
export type SidecarFields = Record<string, FieldValue | boolean>;

/** The columns every row has; a declared field never takes one of these names. */
export const FIXED_COLUMNS = [
  "key",
  "tree",
  "id",
  "uri",
  "path",
  "sha256",
  "view",
  "viewKind",
  "viewAnchor",
  "text",
  "fields",
  "provenance",
  "metadata",
] as const;

/** Every vector column of a rows table starts with this; a declared field never does. */
export const VECTOR_COLUMN_PREFIX = "vec_";

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const FIELD_TYPES: readonly string[] = ["string", "number", "strings", "version"];

/** Returns the declaration when every name and type is valid; otherwise throws `invalid_input`. */
export function checkFields(fields: Fields): Fields {
  for (const [name, type] of Object.entries(fields)) {
    const why = !FIELD_NAME.test(name)
      ? `Field name "${name}" must match ${FIELD_NAME.source}.`
      : (FIXED_COLUMNS as readonly string[]).includes(name)
        ? `Field name "${name}" is a fixed column.`
        : name.startsWith(VECTOR_COLUMN_PREFIX)
          ? `Field name "${name}" starts with "${VECTOR_COLUMN_PREFIX}", which is reserved for vector columns.`
          : !FIELD_TYPES.includes(type)
            ? `Field "${name}" has unknown type "${String(type)}"; use ${FIELD_TYPES.join(", ")}.`
            : undefined;
    if (why) throw new GroveIndexError("invalid_input", why, { details: { field: name } });
  }
  return fields;
}

/** Where a document came from. */
export interface Provenance {
  /** `"push"` for a document an agent pushed, `"folder"` for a folder, else a source's own origin. */
  origin: string;
  via?: string;
  sourceUri?: string;
  retrievedAt?: string;
  pushedAt?: string;
  /** The MCP client, as read from the handshake. */
  client?: { name: string; version: string };
  /** The path of a pushed `file` on the index's machine; the file itself is not kept. */
  sourcePath?: string;
  /** The sha256 and size of the pushed body (for a canonical `document`, of its JSON). */
  sha256?: string;
  size?: number;
  mediaType?: string;
  /** What made the canonical document from the body; image and audio bodies have none. */
  converter?: { id: string; revision: string };
}

/** One row per view of a document, with one vector per space (an embedder's id) that embeds it. */
export interface Row {
  /** Unique key within a table. */
  key: string;
  tree: string;
  id: string;
  uri: string;
  path: string;
  sha256: string;
  view: string;
  /** The view's kind; named apart from `kind` so a declared field of that name never meets it. */
  viewKind: ViewKind;
  /** Where in the document the view lies. */
  anchor?: Anchor;
  /** Original text returned with a hit. */
  text?: string;
  /** Contextual passage for full-text search, falling back to text. */
  searchText?: string;
  /** The exact label before full-text normalization, for embedding a stored passage. */
  passageLabel?: string;
  /** The values of the collection's declared fields. */
  fields: Record<string, FieldValue>;
  sidecar?: SidecarFields;
  provenance?: Provenance;
  metadata?: Record<string, unknown>;
  /** The row's vectors by space; a row has none in a space that does not embed its view. */
  vectors: Record<string, Float32Array>;
}

export type FilterOp = "=" | "!=" | "<" | ">" | "<=" | ">=" | "has" | "in";
/**
 * A parsed filter term; a store never receives an unparsed string. All terms must match. `in`
 * keeps a row whose field is one of `value` (an empty list keeps none).
 */
export type FilterTerm = { access?: boolean } & (
  | { field: string; op: Exclude<FilterOp, "in">; value: Scalar }
  | { field: string; op: "in"; value: Scalar[] }
);

export interface StoreQuery {
  /** Rank by cosine similarity of this vector against the rows' vectors in `space`; rows with none there are skipped. */
  vector?: { space: string; value: Float32Array };
  /** Keep only rows of these kinds (any query); absent keeps every kind. */
  kinds?: ViewKind[];
  /** Rank by full-text match against `text`. */
  text?: string;
  filter?: FilterTerm[];
  /**
   * Read what writing the rows again takes: their vectors and `searchText`. Without it, a row may
   * come back with neither.
   */
  vectors?: boolean;
  /** Read `searchText` without the vectors. */
  searchText?: boolean;
  /**
   * Rank without reading what the rows hold: a store may then return only what names each row
   * (`RowName`). A ranking reads many more rows than a search answers with.
   */
  names?: boolean;
  /** The declared fields that `names` returns too. */
  fields?: string[];
  limit: number;
}

/** What names a row, without what it holds. */
export type RowName = Pick<Row, "key" | "tree" | "id" | "path" | "view" | "viewKind">;

/** A row as read: its vectors are there only when the read asked for them. */
export type StoredRow = Omit<Row, "vectors"> & Partial<Pick<Row, "vectors">>;

export interface Hit {
  row: StoredRow;
  score: number;
}

export interface BuiltFrom {
  head: string;
  at: string;
}

/** What a tree's row set was built from: one per indexable file. */
export interface SourceRow {
  tree: string;
  /** The media's path inside the source, `/`-separated. */
  path: string;
  /** The origin that holds this document; a sync of one origin never touches another's. */
  origin: string;
  /** The source document's `version`. */
  version: string;
  /** sha256 of the file's bytes. */
  sha256: string;
  /** Digest of the listed id, URI, text and fields, optionally followed by ":" and a loaded view context digest, then for a recording by what heard it (`heardMark`). */
  meta: string;
}

/** A cached vector, keyed by content: `view` is `""` for an image (keyed by its own bytes), `#audio` for audio and `#text` for a text. */
export interface CachedVector {
  sha256: string;
  view: string;
  vec: Float32Array;
}

/** An embedding job a vendor runs for one content hash and vector tag, recorded when it is submitted. */
export interface JobRecord {
  sha256: string;
  /** The vector-cache tag of the input: `""` for an image, `#audio`, `#video`. */
  view: string;
  /** The vendor's job id. */
  job: string;
  /** Set once the job is ready: each returned segment's span in seconds, in order; segment i's vector is cached under view `${view}#s${i}`. A span is absent where the vendor gives none. */
  segments?: { startS?: number; endS?: number }[];
}

/** What made one space's vectors; a store holds one per space. */
export interface EmbedderRecord {
  id: string;
  revision: string;
  dimension: number;
  /** The retention terms a hosted space's vectors were made under; absent for a local space. */
  retention?: Retention;
  localEndpoint?: LocalEndpoint;
}

/** One collection (tree) a store holds, as its own ledgers record it. */
export interface CollectionRecord {
  name: string;
  /**
   * documents the store's sources ledger records for it, in one table layout: the store's own
   * when it was opened with one, else the layout whose ledgers were written last
   */
  documents: number;
  builtFrom: BuiltFrom | null;
}

export type LoadHashes = { sha256: string; suffix: string };

export function writeBatch(
  store: Store,
  work: (recovered?: boolean) => Promise<void>,
): Promise<void> {
  return store.batch ? store.batch(work) : work();
}

/** Run write preflight after recovering any interrupted batch. Read-only operations bypass it. */
export async function readForWrite<T>(store: Store, read: () => Promise<T>): Promise<T> {
  let result!: T;
  await writeBatch(store, async () => {
    result = await read();
  });
  return result;
}

/** After a write: the upkeep, at once or, where it runs beside the writes, when some is due. */
export async function tended(store: Store): Promise<void> {
  await (store.tendWhenDue ? store.tendWhenDue() : store.optimize());
}

/** Runs a write that reads a source under one number, where the store numbers its writes. */
export function numbered<T>(store: Store, work: () => Promise<T>): Promise<T> {
  return store.numbered ? store.numbered(work) : work();
}

export interface EraseOptions {
  removed?: boolean;
  now?: boolean;
  built?: boolean;
}

export interface Store {
  /** The bytes of the index files searches rank with, when they were last loaded. */
  readonly indexBytes?: { text: number; vectors: number };
  /** Open existing tables without creating any. */
  warm?(signal?: AbortSignal): Promise<void>;
  /** Probe the store root on each call. */
  ready?(): Promise<boolean>;
  /** Group related mutations on this store. Pass true after recovery if staged decisions must be rechecked. Staged writes may be invisible until the batch resolves. */
  batch?(work: (recovered?: boolean) => Promise<void>): Promise<void>;
  /**
   * Runs a write that is not queued, such as a refresh from a source, under one number taken
   * before the source is read, so that what a newer save stored meanwhile stays. `work` can run
   * again from its start.
   */
  numbered?<T>(work: () => Promise<T>): Promise<T>;
  /** Called by a numbered write once it has found something to write, before it reads more. */
  writes?(): void;
  /** Between two batches of a long write: lets another program that waits to write go first. */
  breathe?(): Promise<void>;
  /** A persistent root's format and last writer. Return undefined only before the first
   * write or for nonpersistent stores. Local status and served operations reject adapters without this method. */
  format(): Promise<IndexFormat | undefined>;
  /** Optional per-store reuse of hashes between pendingWork and refreshTree. */
  readonly pendingHashes?: WeakMap<Source, Map<string, LoadHashes>>;
  /** Every collection (tree) the store holds, sorted by name; never writes. */
  collections(): Promise<CollectionRecord[]>;
  /** The embedders that made this store's vectors, in the order recorded; empty before the first write. */
  embedders(): Promise<EmbedderRecord[]>;
  /** Replaces the recorded embedders. */
  recordEmbedders(records: EmbedderRecord[]): Promise<void>;
  upsert(rows: Row[]): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** Removes every row of these paths in one tree. */
  removePaths(tree: string, paths: string[]): Promise<void>;
  /** Puts these rows in the place of every row of these paths, in one commit: a read finds the old ones or the new. */
  replacePaths(tree: string, paths: string[], rows: Row[], patch?: boolean): Promise<void>;
  /** With neither vector nor text, returns filtered rows in JavaScript key order. Internal filters include key > and key in. */
  query(q: StoreQuery): Promise<Hit[]>;
  /** The best full-text score of these words in any matching row, 0 when none holds them. */
  topScore?(text: string, filter: FilterTerm[]): Promise<number>;
  /** Visit matching rows once, in storage order, in pages of at most 256 hits. */
  scan?(filter: FilterTerm[], o?: Pick<StoreQuery, "vectors" | "searchText">): AsyncIterable<Hit[]>;
  /** Visit the names of matching rows once, in storage order, reading nothing else of them. */
  names?(filter: FilterTerm[]): AsyncIterable<RowName[]>;
  /** When supported, look up sidecars without reading vectors or text: every one, or those of `ids`. */
  sidecars?(tree: string, ids?: string[]): Promise<Map<string, SidecarFields>>;
  /** Invalidate the old head before publishing changed rows and source versions. */
  clearBuiltFrom?(tree: string): Promise<void>;
  recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void>;
  builtFrom(tree: string): Promise<BuiltFrom | undefined>;
  sources(tree: string): Promise<SourceRow[]>;
  /**
   * Whether any document of the tree came from an origin other than this one; with `heardBy`, any
   * recording among them whose words came from something else. A search asks it, so its cost must
   * not grow with the tree. Without it, `sources` is read.
   */
  hasOthers?(tree: string, origin: string, heardBy?: string): Promise<boolean>;
  /** A collection-wide sample of image and video vectors, reused until rows change. */
  pictureSample?(space: string, tree?: string): Promise<readonly Float32Array[]>;
  /**
   * Whether the store may hold a row of one of these kinds with a vector in the given space.
   * A search asks before embedding its words. Without it, every kind may be there.
   */
  mayHold?(kinds: readonly ViewKind[], space?: string): Promise<boolean>;
  /** The ledger records for just these paths, across origins. */
  sourcesByPaths?(tree: string, paths: string[]): Promise<SourceRow[]>;
  /** Pages of paths held by one origin, for reconciling a complete listing. */
  sourcePaths?(tree: string, origin: string): AsyncIterable<string[]>;
  putSources(rows: SourceRow[]): Promise<void>;
  removeSources(tree: string, paths: string[]): Promise<void>;
  /**
   * Drops every row, source, built-from and the embedder record, and the vector cache and job
   * ledger unless `keepVectors`, for building `tree` again. The caller holds the write lock.
   */
  reset(o: { keepVectors: boolean; tree?: string }): Promise<void>;
  /**
   * Drops one tree's rows, sources and built-from, and the vector cache and job ledger unless `keepVectors`;
   * other trees and the embedder record stay. The caller holds the write lock.
   */
  resetTree(tree: string, o: { keepVectors: boolean }): Promise<void>;
  /** Drops what is damaged beyond reading, before a rebuild. The caller holds the write lock. */
  dropDamaged?(): Promise<void>;
  /** As resetTree, preserving paths held by other origins. */
  resetOrigin?(tree: string, origin: string, o: { keepVectors: boolean }): Promise<void>;
  /** Cached vectors of one embedder (`<id>@<revision>`), by `sha256` and `view`. */
  cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]>;
  cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void>;
  /** Recorded jobs of one embedder (`<id>@<revision>`), by `sha256` and `view`. */
  jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]>;
  /** Records jobs, replacing any with the same `sha256` and `view`. The caller holds the write lock. */
  recordJobs(embedder: string, jobs: JobRecord[]): Promise<void>;
  /** Forgets these jobs. The caller holds the write lock. */
  removeJobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<void>;
  /** Compacts and indexes after a batch of writes; a writer calls it under the write lock. */
  optimize(): Promise<void>;
  /** Where the upkeep runs beside the writes: starts it when some is due, and waits for nothing. */
  tendWhenDue?(): Promise<void>;
  /**
   * Rewrites the files that still hold what was deleted, and deletes the replaced ones once no read
   * can be using them: after a delay, or at once with `now`. `removed` says the write just made
   * removed documents, so their files are rewritten without waiting. `built` says it completed the
   * collection, which counts as `now` when that ends a rebuild. `sweep`
   * drops the queue's own files and says whether all of them went. The caller holds the
   * write lock.
   */
  erase?(o: EraseOptions): Promise<RemovalStatus>;
  /** Whether every copy of deleted documents is gone. */
  removal?(): Promise<RemovalStatus>;
  /** Whether `erase` has something to do now. */
  eraseDue?(): Promise<boolean>;
}

/** A failed write can leave searchable rows without a source. Only another origin's ledger entry protects a path. */
export async function resetOriginPaths(
  store: Pick<Store, "removePaths" | "removeSources"> & Required<Pick<Store, "sourcePaths">>,
  tree: string,
  origin: string,
  rows: AsyncIterable<string[]>,
  protectedPaths: (paths: string[]) => Promise<Set<string>>,
  clearBuild: () => Promise<void>,
): Promise<void> {
  for await (const page of rows) {
    const paths = [...new Set(page)];
    const keep = await protectedPaths(paths);
    const remove = paths.filter((path) => !keep.has(path));
    if (remove.length) await store.removePaths(tree, remove);
  }
  for await (const paths of store.sourcePaths(tree, origin)) {
    await store.removeSources(tree, paths);
  }
  await clearBuild();
}
