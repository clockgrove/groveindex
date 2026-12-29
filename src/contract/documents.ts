import type { CanonicalDocument } from "@clockgrove/groveconvert";
import type { ReadOptions } from "../deadline.ts";
import type { UnreadDocument } from "../source.ts";
import type { FieldValue, FilterTerm } from "../store.ts";
import type { FindQuery } from "./find.ts";
import type { Queued } from "./jobs.ts";

/** A document an agent hands over: exactly one of `markdown`, `bytes` (with `mediaType`), `file` and `document`. */
export interface PutDocument {
  id: string;
  markdown?: string;
  /** base64 */
  bytes?: string;
  mediaType?: string;
  /** A path on the machine of the index it is put to. */
  file?: string;
  uri?: string;
  fields?: Record<string, FieldValue>;
  metadata?: Record<string, unknown>;
  /** A canonical document (GroveConvert's format), indexed as given. */
  document?: CanonicalDocument;
  /** The bytes of the `document`'s extracted assets, base64, by asset id. */
  assetBytes?: Record<string, string>;
  /** base64 image */
  screenshot?: string;
  collection?: string;
  /** The tool that supplied it. */
  via?: string;
  sourceUri?: string;
  retrievedAt?: string;
}

export interface PutOptions {
  /** The MCP client as read from the handshake, never from a document. */
  client?: { name: string; version: string };
  /** The id of a paid or off-machine transcriber the caller allows to run on this put's audio. */
  transcriber?: string;
  /** @internal Folders a document's `file` must lie in, by its real path. */
  within?: string[];
}

export interface PutWritten {
  secretsRemoved?: number;
  writtenIds: string[];
  unchangedIds: string[];
  embeddedImages: number;
  embeddedTexts: number;
  embeddedAudio: number;
  transcribedS: number;
  /** Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed. */
  unread?: UnreadDocument[];
}

/** What a put answers: what it wrote, or the job that will write it. */
export type PutResult = PutWritten | Queued;

/** Document ids, or a nonempty conjunction of declared field filters. */
export type DocumentSelector = string | string[] | { filter: FilterTerm[] };

export interface PatchResult {
  /** The indexed documents it changed. */
  patched: number;
  /** The documents of jobs, not indexed yet, that get the fields once they are. */
  queued: number;
}

/** Which part of a document's text to return. */
export interface TextRequest {
  /** Center the text on the passage at this view, such as a hit's `view`. */
  view?: string;
  /** Start here instead, in characters; a result's `nextOffset` continues it. */
  offset?: number;
  /** The most characters, 1 to 200,000; 20,000 when absent. */
  limit?: number;
}

export interface StoredText {
  content: string;
  /** Where `content` starts in the whole text. */
  offset: number;
  /** The whole text's length in characters. */
  length: number;
  /** Where to go on, when there is more. */
  nextOffset?: number;
}

export interface StoredDocument {
  id: string;
  uri: string;
  fields: Record<string, FieldValue | boolean>;
  metadata?: Record<string, unknown>;
  /** From `get`, when asked for and the document has text. */
  text?: StoredText;
}

export interface GetRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  id: string;
  /** Also return the document's text, or part of it. */
  text?: TextRequest | true;
}

export interface ListRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  offset?: number;
  limit?: number;
}

export interface ListResult {
  documents: StoredDocument[];
  nextOffset?: number;
}

/** Document ids to look for, any number of them: a client sends many in several requests. Only documents that pass `where` and `filter` are told of. */
export interface HeldDocumentsRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  ids: string[];
}

/** Which of the requested ids the index knows, each list in request order. An id in neither is unknown to it. */
export interface HeldDocumentsResult {
  /** Those in the index now. */
  ids: string[];
  /** Those that are not, and were sent: they wait to be indexed. */
  queued: string[];
}
