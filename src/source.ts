/**
 * What the indexer reads. The app supplies a `Source`; the package defines the shape it needs,
 * so the indexer and its tests depend on no app.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { GroveIndexError } from "./errors.ts";
import type { FieldValue, Fields } from "./store.ts";

/** One indexable document, as listed: cheap to produce, no media bytes read. */
export interface SourceDocument {
  id: string;
  uri: string;
  /** The media's path inside the source, `/`-separated; with `size` and `mtimeMs`, what freshness compares. */
  path: string;
  size: number;
  mtimeMs: number;
  /** Full-text indexed and embedded as the text vector; derived from the fields when absent. */
  text?: string;
  fields?: Record<string, FieldValue>;
}

/** A document loaded on demand: the media's bytes and each image view to embed. */
export interface LoadedDocument {
  bytes: Uint8Array;
  /** The content hash when the caller already took it; otherwise taken of `bytes`. */
  sha256?: string;
  /** One per view; a still image has one view named `""`. */
  views: { view: string; image: Uint8Array }[];
}

export interface Source {
  list(): Promise<SourceDocument[]>;
  load(doc: SourceDocument): Promise<LoadedDocument>;
  /** The commit the source is on, recorded as `builtFrom.head`. */
  head?(): Promise<string>;
  /** Whether the source changed since `commit`. */
  changedSince?(commit: string): Promise<boolean>;
  /** Whether the source has no uncommitted changes. */
  clean?(): Promise<boolean>;
}

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/**
 * The key of a folder's rows: the sha256 of its real path. The native realpath, so every
 * spelling of one folder gives one key: on Windows it expands 8.3 short names (a `RUNNER~1` temp
 * folder) and Git's forward-slash top level alike, which the JavaScript one leaves as they are.
 */
export function treeKey(folder: string): string {
  return sha256Hex(realpathSync.native(folder));
}

/** The text a document is full-text indexed and embedded by. */
export function documentText(doc: SourceDocument, fields: Fields): string {
  if (doc.text !== undefined) return doc.text;
  return Object.entries(fields)
    .flatMap(([name, type]) => {
      const v = doc.fields?.[name];
      return type === "number" || v === undefined ? [] : [v].flat();
    })
    .filter((s): s is string => typeof s === "string" && s !== "")
    .join("\n");
}

/** The sha256 of a document's id, uri, text and field values: what decides whether its rows need rewriting. */
export function documentMeta(doc: SourceDocument, fields: Fields): string {
  const values = Object.keys(fields)
    .sort()
    .map((name) => [name, doc.fields?.[name] ?? null]);
  return sha256Hex(
    JSON.stringify({ id: doc.id, uri: doc.uri, text: documentText(doc, fields), fields: values }),
  );
}

/** Throws `invalid_input` for a field the collection did not declare or a value of the wrong type. */
export function checkDocument(doc: SourceDocument, fields: Fields): void {
  for (const [name, value] of Object.entries(doc.fields ?? {})) {
    const type = fields[name];
    const ok =
      value === undefined ||
      (type === "number"
        ? typeof value === "number" && Number.isFinite(value)
        : type === "strings"
          ? Array.isArray(value) && value.every((v) => typeof v === "string")
          : type !== undefined && typeof value === "string");
    if (type === undefined || !ok) {
      throw new GroveIndexError(
        "invalid_input",
        type === undefined
          ? `Document "${doc.id}" has undeclared field "${name}".`
          : `Document "${doc.id}": field "${name}" is not a valid ${type} value.`,
        { details: { id: doc.id, field: name } },
      );
    }
  }
}
