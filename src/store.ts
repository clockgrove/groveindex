/** The store interface: one place for the vector database vendor. */
import { GroveIndexError } from "./errors.ts";

export type Scalar = string | number | boolean;

/** The type of one declared field. `version` is a string whose `<` and `>` order as versions. */
export type FieldType = "string" | "number" | "strings" | "version";

/** A collection's declaration: its field names and their types. */
export type Fields = Readonly<Record<string, FieldType>>;

export type FieldValue = string | number | string[];

/** The columns every row has; a declared field never takes one of these names. */
export const FIXED_COLUMNS = [
  "key",
  "tree",
  "id",
  "uri",
  "path",
  "sha256",
  "view",
  "text",
  "imageVec",
  "textVec",
  "fields",
] as const;

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const FIELD_TYPES: readonly string[] = ["string", "number", "strings", "version"];

/** Returns the declaration when every name and type is valid; otherwise throws `invalid_input`. */
export function checkFields(fields: Fields): Fields {
  for (const [name, type] of Object.entries(fields)) {
    const why = !FIELD_NAME.test(name)
      ? `Field name "${name}" must match ${FIELD_NAME.source}.`
      : (FIXED_COLUMNS as readonly string[]).includes(name)
        ? `Field name "${name}" is a fixed column.`
        : !FIELD_TYPES.includes(type)
          ? `Field "${name}" has unknown type "${String(type)}"; use ${FIELD_TYPES.join(", ")}.`
          : undefined;
    if (why) throw new GroveIndexError("invalid_input", why, { details: { field: name } });
  }
  return fields;
}

/** One row per view of a document. Vector columns are `imageVec` and `textVec`. */
export interface Row {
  /** Unique key within a table. */
  key: string;
  tree: string;
  id: string;
  uri: string;
  path: string;
  sha256: string;
  view: string;
  /** Full-text searched. */
  text?: string;
  /** The values of the collection's declared fields. */
  fields: Record<string, FieldValue>;
  imageVec?: Float32Array;
  textVec?: Float32Array;
}

export type FilterOp = "=" | "!=" | "<" | ">" | "<=" | ">=" | "has" | "in";
/**
 * A parsed filter term; a store never receives an unparsed string. All terms must match. `in`
 * keeps a row whose field is one of `value` (an empty list keeps none).
 */
export type FilterTerm =
  | { field: string; op: Exclude<FilterOp, "in">; value: Scalar }
  | { field: string; op: "in"; value: Scalar[] };

export interface StoreQuery {
  /** Rank by cosine similarity of this vector against `column`. */
  vector?: { column: "imageVec" | "textVec"; value: Float32Array };
  /** Rank by full-text match against `text`. */
  text?: string;
  filter?: FilterTerm[];
  limit: number;
}

export interface Hit {
  row: Row;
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
  size: number;
  mtimeMs: number;
  /** sha256 of the file's bytes. */
  sha256: string;
  /** sha256 of the document's id, uri, text and fields, so a field edit alone re-embeds only its text. */
  meta: string;
}

/** A cached vector, keyed by content: `view` is the image view, or `#text` for a text's vector. */
export interface CachedVector {
  sha256: string;
  view: string;
  vec: Float32Array;
}

/** What made an index's vectors; one per store. */
export interface EmbedderRecord {
  id: string;
  revision: string;
  route?: string;
  model?: string;
  dimension: number;
}

export interface Store {
  /** The embedder that made this store's vectors, or undefined before its first write. */
  embedder(): Promise<EmbedderRecord | undefined>;
  recordEmbedder(record: EmbedderRecord): Promise<void>;
  upsert(rows: Row[]): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** Removes every row of these paths in one tree. */
  removePaths(tree: string, paths: string[]): Promise<void>;
  /** With neither vector nor text, returns filtered rows in key order. */
  query(q: StoreQuery): Promise<Hit[]>;
  recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void>;
  builtFrom(tree: string): Promise<BuiltFrom | undefined>;
  sources(tree: string): Promise<SourceRow[]>;
  putSources(rows: SourceRow[]): Promise<void>;
  removeSources(tree: string, paths: string[]): Promise<void>;
  /**
   * Drops every row, source, built-from and the embedder record, and the vector cache unless
   * `keepVectors`. The caller holds the write lock.
   */
  reset(o: { keepVectors: boolean }): Promise<void>;
  /**
   * Drops one tree's rows, sources and built-from, and the vector cache unless `keepVectors`;
   * other trees and the embedder record stay. The caller holds the write lock.
   */
  resetTree(tree: string, o: { keepVectors: boolean }): Promise<void>;
  /** Cached vectors of one embedder (`<id>@<revision>`), by `sha256` and `view`. */
  cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]>;
  cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void>;
  /** Compacts and indexes after a batch of writes; a writer calls it under the write lock. */
  optimize(): Promise<void>;
}
