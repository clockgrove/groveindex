import type { ReadOptions } from "../deadline.ts";
import type { Units } from "../hosted/prices.ts";
import type { Anchor, ListingOmission, UnreadDocument, ViewKind } from "../source.ts";
import type { FieldValue, Provenance, SidecarFields } from "../store.ts";
import type { CaptureForecast, ConversionForecast } from "./conversion.ts";
import type { IngestJobStatus } from "./jobs.ts";

/**
 * One view of a document. `image` and `audio` are base64 and are sent only to sync, never to
 * pending. A caller that embedded a view sends its `vectors` by space instead of the bytes. A view
 * may be sent as its `sha256` and `mediaType` alone, for a server with a blob source to read.
 */
export interface SyncView {
  context?: string;
  view: string;
  kind?: ViewKind;
  anchor?: Anchor;
  sha256: string;
  mediaType?: string;
  /** An image's width times height, read from its header, so pending work can be priced without the bytes. */
  pixels?: number;
  /** An audio or video view's length in seconds, read from its header, so pending work can be priced without the bytes. */
  seconds?: number;
  image?: string;
  audio?: string;
  video?: string;
  /**
   * @internal Reads the view's image, audio or video, as often as it is called: in place of base64, for an
   * index that `readsViews`. JSON has no place for it.
   */
  read?: () => Promise<Uint8Array>;
  /** @internal How many bytes `read` gives. */
  size?: number;
  /**
   * Where a server finds the view's image, audio or video: in the part of this name, sent before
   * with `PUT …/parts/{sha256}`, from byte `at` on, `bytes` bytes long.
   */
  part?: string;
  at?: number;
  bytes?: number;
  text?: string;
  /** `text` without its Markdown marks, which is what is embedded; absent when it has none. */
  plain?: string;
  vectors?: Record<string, number[]>;
}

/**
 * A document's content hash and views; `textVectors` are, by space, the vectors of the document's
 * text as the index composes it, from a caller that embeds.
 */
export interface SyncContent {
  /** Replacements made by the source before it cut the document into views. */
  secretsRemoved?: number;
  sha256: string;
  views: SyncView[];
  textVectors?: Record<string, number[]>;
}

/** A listed document; `content` is present only once the backend asked for it. */
export interface SyncDocument {
  id: string;
  uri: string;
  version: string;
  text?: string;
  textInViews?: boolean;
  passageTitle?: string;
  fields?: Record<string, FieldValue>;
  sidecar?: SidecarFields;
  /** Where the document came from (a source path, its sha256, size, media type, converter), stored with its rows. */
  provenance?: Omit<Provenance, "origin">;
  /** @internal Set when it could not be read: what the index holds of it stays as it is. */
  keep?: boolean;
  content?: SyncContent;
}

export interface SyncRequest {
  documents: SyncDocument[];
  head?: string;
  rebuild?: boolean;
  /** The origin of the listed documents; "source" when absent. "push" is refused. */
  origin?: string;
  /** The embedder of each space whose vectors the request carries. */
  vectorsBy?: { id: string; revision: string }[];
  /** The id of a paid or off-machine transcriber the caller allows to run in this request. */
  transcriber?: string;
  /** @internal The client's own id for one call, the same each time it sends the call again. */
  callId?: string;
}

/** View content hashes of one kind. */
export interface HeldViewsRequest extends ReadOptions {
  views: string[];
  /** Whose vectors are asked after: `image` when absent. */
  kind?: "image" | "audio" | "video";
}

/** The requested hashes whose vectors the index already holds in every space taking the kind, in request order. */
export interface HeldViewsResult {
  views: string[];
}

/** What a sync wrote. `needed` lists the ids whose content the backend still wants. */
export interface SyncWritten {
  secretsRemoved?: number;
  /** Parts that documents in `needed` name and the server does not hold: send them again. */
  missing?: string[];
  /** Files, sidecars and individual fields omitted during sync. */
  leftOut?: ListingOmission[];
  needed: string[];
  /** Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed. */
  unread?: UnreadDocument[];
  /** How many documents could not be sent or indexed; `errors` lists them. */
  failed?: number;
  /** The documents that could not be sent, were refused, or that a job could not index. */
  errors?: IngestJobStatus["errors"];
  written: number;
  removed: number;
  embeddedImages: number;
  embeddedTexts: number;
  embeddedAudio: number;
  embeddedVideo: number;
  transcribedS: number;
}

/** A sync whose write is a job. `needed` is present only while the sync still wants content; the last step is exactly `{ job }`. */
export interface SyncQueued {
  job: string;
  needed?: string[];
  /** Parts that documents in `needed` name and the server does not hold: send them again. */
  missing?: string[];
  /** Documents that could not be sent or were refused. The index keeps what it has of them. */
  errors?: IngestJobStatus["errors"];
  /** Documents with a view that could not be read, which the job indexes without it. */
  unread?: UnreadDocument[];
}

export type SyncResult = (SyncWritten | SyncQueued) & {
  /** @internal Earlier jobs this folder sync joins, as they stood at listing time. */
  joining?: IngestJobStatus[];
};

/** What a hosted space's pending work costs: a figure, or `"unknown"` where the price is unpublished or the work unmeasured; never 0 for lack of knowledge. */
export type Price = { usd: number } | "unknown";

/** The work a sync would do, counted without embedding anything; totals are over spaces. `price` totals the hosted spaces, `"unknown"` if any is. */
export interface PendingResult {
  needed: string[];
  images: number;
  texts: number;
  audio: number;
  video: number;
  spaces: {
    space: string;
    images: number;
    texts: number;
    audio: number;
    video: number;
    /** Hosted spaces only. */
    units?: Units;
    price?: Price;
  }[];
  price: Price;
  audioWindows: number;
  /** True when a sync would transcribe audio, even if its duration is unknown. */
  needsTranscriber: boolean;
  /** Known seconds of audio to transcribe. */
  transcribeS: number;
  fingerprint: string;
  /** Present when the source converts; counted before any conversion runs. */
  conversion?: ConversionForecast;
  /** Present when a named service captures the source's pages. They are in `needed`; what embedding them takes is not counted, nor is this price part of `price`. */
  capture?: CaptureForecast;
}
