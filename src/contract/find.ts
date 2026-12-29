import type { ReadOptions } from "../deadline.ts";
import type { SignalName } from "../find.ts";
import type { Anchor, ViewKind } from "../source.ts";
import type { BuiltFrom, FieldValue, FilterTerm, Provenance } from "../store.ts";

/**
 * A stored document by id or URI, an image's or an audio clip's encoded bytes as base64, or a
 * vector in the named space (the first space when absent).
 */
export type Example =
  | { sha256: string }
  | { id: string }
  | { uri: string }
  | { image: string }
  | { audio: string }
  | { vector: number[]; space?: string };

export interface FindQuery extends ReadOptions {
  mode?: "hybrid" | "keyword" | "vector";
  minScore?: number;
  /** Keep at most this many hits per declared field value across all pages, after reranking. */
  perValue?: { field: string; limit: number };
  cursor?: string;
  include?: "documentText"[];
  /** The most passages each hit lists in `passages`, 1 to 20. Absent, a hit has only its `text`. */
  passages?: number;
  /**
   * The most characters of `context` each hit carries, up to 200,000: the text around the places
   * that matched. Absent or 0, a hit has only its `text`.
   */
  context?: number;
  /** @internal findAcross requests extra results while retaining the caller's limit and example grouping. */
  merge?: { limit?: number; examples: number[] };
  words?: string;
  like?: Example | Example[];
  where?: string | string[];
  filter?: FilterTerm[];
  limit?: number;
  /**
   * `true`: every space embeds the words and any example picture or recording, sending them to a
   * hosted service. `false`: no hosted (paid) space embeds anything at query time. Absent: every
   * space embeds the words unless the index's `embedWords` is false; an example picture or
   * recording is never sent to a hosted space, which answers from a stored vector found by content hash.
   */
  embedQuery?: boolean;
}

/** One ranking that placed a hit; `space` names a vector ranking's space, `example` the example's position in `like`. */
export interface Signal {
  signal: SignalName;
  space?: string;
  example?: number;
  rank: number;
  score: number;
}

/** One place in a document that matched. */
export interface Passage {
  view: string;
  media: ViewKind;
  /** Where in the document it lies. */
  anchor?: Anchor;
  /** Its text; absent for an image or sound. */
  text?: string;
  /** Orders the passages of one document; it does not compare across documents. */
  score: number;
}

/** A run of a document's text. */
export interface ContextPiece {
  text: string;
  /** Where it starts in the whole text, which `get` reads on from. */
  offset: number;
}

export interface IndexHit {
  collection: string;
  id: string;
  uri: string;
  rank: number;
  score: number;
  view: string;
  /** The kind of the view that matched best. */
  media: ViewKind;
  /** Where in the document that view lies. */
  anchor?: Anchor;
  fields: Record<string, FieldValue | boolean>;
  /** The matched passage. */
  text?: string;
  /** The document's matching passages, when asked for: the hit's own first, then best first. */
  passages?: Passage[];
  /**
   * When asked for, the text around the document's best passages: each one's page, slide, sheet or
   * section, as far as the limit allows, in reading order.
   */
  context?: ContextPiece[];
  documentText?: string;
  provenance: Provenance;
  metadata?: Record<string, unknown>;
  signals: Signal[];
}

export interface IndexFreshness {
  collection: string;
  backend: string;
  fresh: boolean;
  builtFrom: BuiltFrom | null;
  /** True when no build finished but the index holds documents a source (a folder, a feed, web pages) wrote. */
  fromSource?: boolean;
  /** The spaces searched, from a server whose key may not describe the collection. */
  spaces?: { id: string; revision: string }[];
}

/** A space that ranked nothing for part of a search, and why. */
export interface SpaceLeftOut {
  space: string;
  input: "words" | "example";
  /** `query`: the query said `embedQuery: false`; `setting`: the index or server turned off embedding a search's words; `not_asked`: an example picture or recording is sent to a hosted space only with `embedQuery: true`, and the space holds no vector for it; `read_only`: the space sends under retention "provider-terms" and this read-only index cannot record that. */
  reason: "query" | "setting" | "not_asked" | "read_only";
}

export interface FindResult {
  /** Committed documents searchable by words alone. Absent when none. */
  pendingVectors?: number;
  /** @internal Paging information for findAcross. Only unranked results have a total. */
  merge?: { limit: number; total?: number };
  nextCursor?: string;
  hits: IndexHit[];
  /** Set when a hosted reranker was asked, which it is only where it can change the page; with `error`, it failed and the hits keep the order they had without it. */
  reranked?: { by: string; error?: string };
  /** Spaces that ranked nothing for part of the search; absent when none was left out. */
  spacesLeftOut?: SpaceLeftOut[];
  fresh: boolean;
  indexes: IndexFreshness[];
}

export interface OutliersRequest extends ReadOptions {
  filter?: FilterTerm[];
  ids: string[];
}

export interface OutliersResult {
  members: number;
  ranking: { id: string; distance: number }[];
}
