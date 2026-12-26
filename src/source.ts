/**
 * What the indexer reads. The app supplies a `Source`; the package defines the shape it needs,
 * so the indexer and its tests depend on no app.
 */
import { createHash } from "node:crypto";
import type {
  CaptureForecast,
  ConversionForecast,
  ConversionStatus,
} from "./contract/conversion.ts";
import type { DecoderStatus } from "./contract/status.ts";
import { GroveIndexError } from "./errors.ts";
import type { SyncDocument, SyncRequest, SyncView } from "./contract/sync.ts";
import { documentInput, documentText, modalityOf, toBase64, viewInput } from "./portable.ts";
import type { PassageModel } from "./passages.ts";
import {
  checkFields,
  type FieldValue,
  type FieldType,
  type Fields,
  type Provenance,
  type SidecarFields,
} from "./store.ts";

/** The kind of one view of a document. */
export type ViewKind = "image" | "audio" | "video" | "transcript" | "generated" | "text";

/** The kind of media a document is or holds. */
export type MediaKind = "image" | "audio" | "video" | "text";

/** Where in its document a view lies; inside an email's attachment, also the names of the attachments. */
export type Anchor =
  | ({ startS: number; endS: number } & { attachment?: string[] })
  | ({ page: number; bbox?: [number, number, number, number] } & { attachment?: string[] })
  | ({ section: string[] } & { attachment?: string[] })
  | ({ sheet: string; range: string } & { attachment?: string[] })
  | ({ slide: number } & { attachment?: string[] })
  | ({ fragment: string } & { attachment?: string[] });

/** One indexable document, as listed: cheap to produce, no media bytes read. */
export interface SourceDocument {
  id: string;
  uri: string;
  /** The media's path inside the source, `/`-separated. */
  path: string;
  /** An opaque string that changes whenever the document's content does; what freshness compares. */
  version: string;
  /** Full-text indexed and embedded as the text vector; derived from the fields when absent. */
  text?: string;
  /** The canonical text is already represented by anchored views. */
  textInViews?: boolean;
  /** Title for passages when the source has no title field. */
  passageTitle?: string;
  fields?: Record<string, FieldValue>;
  sidecar?: SidecarFields;
  provenance?: Omit<Provenance, "origin">;
  /** Set when it could not be read: what the index holds of it stays as it is. */
  keep?: boolean;
  metadata?: Record<string, unknown>;
}

/** One view of a loaded document: an image, an audio clip or a text, with where it lies. */
export interface LoadedView {
  /** The view's name, unique within the document; a still image has one view named `""`. */
  view: string;
  /** Defaults to `image`. */
  kind?: ViewKind;
  anchor?: Anchor;
  image?: Uint8Array;
  audio?: Uint8Array;
  video?: Uint8Array;
  text?: string;
  /** `text` without its Markdown marks, which is what is embedded; absent when it has none. */
  plain?: string;
  /** Title and headings that fit alongside this passage. Empty suppresses inferred context. */
  context?: string;
  /** An image's width times height when the caller already read it; otherwise read from `image`'s header. */
  pixels?: number;
  /** An audio or video view's length in seconds, as measured where its bytes are (its time anchor wins). */
  seconds?: number;
  /** The hash of the view's image, audio or text when the caller already took it; otherwise taken of that. */
  sha256?: string;
  /**
   * Reads the view's image, audio or video again, for a view that holds none and names its `sha256`.
   */
  read?: () => Promise<Uint8Array>;
  /** How many bytes `read` gives. */
  size?: number;
}

/** Why a document's content, or part of it, could not be read. */
export interface ReadProblem {
  code: string;
  message: string;
  /** Set when the file changed or could not be opened: the next sync reads it again, whatever its version. */
  again?: true;
}

/** A document whose content, or part of it, could not be read. Its name, its fields and what was read are indexed. */
export interface UnreadDocument extends ReadProblem {
  id: string;
}

/** A document loaded on demand: the media's bytes and each view to embed. */
export interface LoadedDocument {
  /** Empty when the caller took `sha256` and does not hold the file, as for a recording. */
  bytes: Uint8Array;
  /** The content hash when the caller already took it; otherwise taken of `bytes`. */
  sha256?: string;
  views: LoadedView[];
  /** Set when the content could not be read, so `views` lacks it. */
  problem?: ReadProblem;
}

export const DEFAULT_ORIGIN = "source";
export const PUSH_ORIGIN = "push";

export interface SourceOmission {
  path: string;
  reason: "lfs_pointer";
}

export interface SidecarOmission {
  id: string;
  field?: string;
  reason: "invalid_json" | "invalid_value" | "invalid_field" | "reserved_field";
}

export type ListingOmission = SourceOmission | SidecarOmission;

/** A listed file became ineligible before its content was requested. */
export class SourceOmitted extends Error {
  readonly omission: SourceOmission;

  constructor(omission: SourceOmission) {
    super(`${omission.path}: ${omission.reason}`);
    this.omission = omission;
  }
}

export interface Source {
  /** The origin its documents carry; `"source"` when absent. `"push"` is reserved. */
  origin?: string;
  list(
    onOmit?: (item: SourceOmission) => void,
    onSidecarOmit?: (item: SidecarOmission) => void,
  ): Promise<SourceDocument[]>;
  load(doc: SourceDocument, model?: PassageModel): Promise<LoadedDocument>;
  /** For a source whose `list` captures pages with a service: what it lists without asking the service, and what is left to capture. */
  forecastCaptures?(): Promise<{ docs: SourceDocument[]; capture: CaptureForecast }>;
  /** The commit the source is on, recorded as `builtFrom.head`. */
  head?(): Promise<string>;
  /** Whether the source changed since `commit`. */
  changedSince?(commit: string): Promise<boolean>;
  /** Whether the source has no uncommitted changes. */
  clean?(): Promise<boolean>;
  /** The audio decoders the source's `load` uses, as `status()` reports them. */
  decoders?(): DecoderStatus[];
  /** Forecasts the conversions loading these documents would run, converting nothing. */
  forecastConversions?(docs: SourceDocument[]): Promise<ConversionForecast>;
  /** The files and folders it passes over because their names start with a dot. */
  hidden?(): Promise<{ files: number; folders: number }>;
  /** What its conversions report: converters missing here, per-file warnings and stale conversions. */
  conversionStatus?(): Promise<ConversionStatus>;
  /** Called when a sync has ended, to drop what the source keeps for documents that are gone. */
  forget?(o: { rebuild: boolean }): Promise<void>;
}

export const originOf = (source: Source): string => source.origin ?? DEFAULT_ORIGIN;

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

export { documentInput, documentText, viewInput };

export const viewKind = (v: LoadedView): ViewKind => v.kind ?? "image";

/** The view's hash: its `sha256`, else that of its image, audio or text (of no bytes when it has none). */
export const viewSha256 = (v: LoadedView): string =>
  v.sha256 ?? sha256Hex(v.image ?? v.audio ?? v.video ?? v.plain ?? v.text ?? new Uint8Array());

/** The bytes a view holds: its image, audio or video. */
export const heldBytes = (v: LoadedView): Uint8Array | undefined => v.image ?? v.audio ?? v.video;

/** The refusal of a view that is not what it was when its hash was taken. */
export const changed = (view?: string): GroveIndexError =>
  new GroveIndexError("decode_failed", "The file changed while it was read.", {
    details: { reason: "changed", ...(view !== undefined && { view }) },
    hint: "Index it again.",
  });

/** Whether an error says that a document can't be read, not that its reader can't run. */
export const unreadable = (error: unknown): error is GroveIndexError =>
  error instanceof GroveIndexError &&
  error.code === "decode_failed" &&
  error.details.started !== false;

/** What is reported of a document that could not be read. */
export const problemOf = (error: GroveIndexError): ReadProblem => ({
  code: error.code,
  message: error.message,
  ...(["changed", "not_opened"].includes(String(error.details.reason)) && { again: true as const }),
});

/** The version a document is kept under: one that no listing has where it is to be read again. */
export const keptVersion = (version: string, problem?: ReadProblem): string =>
  problem?.again ? `${version}:unread` : version;

/** A document's hash, or another one where a view is missing, so that the whole is not taken for known. */
export const contentHash = (sha256: string, missing: unknown): string =>
  missing ? sha256Hex(`unread:${sha256}`) : sha256;

/** A view's image, audio or video, read again when it holds none; then it must be what was hashed. */
export async function viewBytes(v: LoadedView): Promise<Uint8Array | undefined> {
  const held = heldBytes(v);
  if (held !== undefined || !v.read) return held;
  const bytes = await v.read();
  if (sha256Hex(bytes) !== v.sha256) throw changed(v.view);
  return bytes;
}

/** The sha256 of a document's id, uri, text and field values: what decides whether its rows need rewriting. */
export function documentMeta(doc: SourceDocument, fields: Fields): string {
  const values = Object.keys(fields)
    .sort()
    .map((name) => [name, doc.fields?.[name] ?? null]);
  return sha256Hex(
    JSON.stringify({
      id: doc.id,
      uri: doc.uri,
      text: documentText(doc, fields),
      passageTitle: doc.passageTitle,
      textInViews: doc.textInViews,
      fields: values,
      sidecar: doc.sidecar,
    }),
  );
}

export function isSidecarValue(value: unknown): value is FieldValue | boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((v) => typeof v === "string"))
  );
}

export function matchesFieldType(value: unknown, type: FieldType | undefined): value is FieldValue {
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "strings") return Array.isArray(value) && value.every((v) => typeof v === "string");
  // A filter that orders versions names those it allows, which it cannot of one with a NUL character.
  if (type === "version") return typeof value === "string" && !value.includes("\0");
  return type === "string" && typeof value === "string";
}

/** Throws `invalid_input` for a field the collection did not declare or a value of the wrong type. */
export function checkDocument(doc: SourceDocument, fields: Fields): void {
  for (const [name, value] of Object.entries(doc.sidecar ?? {})) {
    checkFields({ [name]: "string" });
    if (Object.hasOwn(doc.fields ?? {}, name) || !isSidecarValue(value)) {
      throw new GroveIndexError(
        "invalid_input",
        `Document "${doc.id}" has invalid sidecar field "${name}".`,
        { details: { id: doc.id, field: name } },
      );
    }
  }
  for (const [name, value] of Object.entries(doc.fields ?? {})) {
    const type = fields[name];
    const ok = value === undefined || matchesFieldType(value, type);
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

/**
 * The request as JSON can hold it: what its views would `read`, in base64. A document with a view
 * that can't be read goes without that view, and is reported.
 */
export async function withoutReads(
  request: SyncRequest,
): Promise<{ request: SyncRequest; unread: UnreadDocument[] }> {
  const documents: SyncDocument[] = [];
  const unread: UnreadDocument[] = [];
  for (const doc of request.documents) {
    const views: SyncView[] = [];
    let failed: GroveIndexError | undefined;
    for (const { read, size: _size, ...view } of doc.content?.views ?? []) {
      const kind = modalityOf(view.kind);
      try {
        if (read && kind !== "text") view[kind] = toBase64(await read());
        views.push(view);
      } catch (error) {
        if (!unreadable(error)) throw error;
        failed = error;
      }
    }
    const problem = failed && problemOf(failed);
    if (problem) unread.push({ id: doc.id, ...problem });
    documents.push(
      doc.content
        ? {
            ...doc,
            version: keptVersion(doc.version, problem),
            ...(problem?.again && { keep: true }),
            content: { ...doc.content, sha256: contentHash(doc.content.sha256, failed), views },
          }
        : doc,
    );
  }
  return { request: { ...request, documents }, unread };
}
