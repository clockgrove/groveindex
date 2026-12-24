/**
 * The index contract uses plain JSON data except for library-only cancellation signals.
 */
import type { RemovalStatus } from "./removal.ts";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { checkDeadline, readOptions, type ReadOptions, withDeadline } from "./deadline.ts";
import type { Providers } from "./device.ts";
import type { CollectionInfo } from "./collections.ts";
import { searchPage } from "./search-page.ts";
import { GroveIndexError, type GroveIndexErrorCode } from "./errors.ts";
import type { IndexFormat } from "./index-format.ts";
import type { PassageModel } from "./passages.ts";
import type { EmbedderInput, LocalEndpoint } from "./embedder.ts";
import type { Retention } from "./hosted/route.ts";
import type { HostedDescriptor } from "./hosted/embedder.ts";
import { imagePixels, mediaSeconds } from "./hosted/media.ts";
import type { PriceRow, Units } from "./hosted/prices.ts";
import { fuseGroups, poolFor, RRF_K, type SignalName } from "./find.ts";
import {
  type Anchor,
  type LoadedView,
  type MediaKind,
  type Source,
  type SourceDocument,
  type ListingOmission,
  SourceOmitted,
  sha256Hex,
  type ViewKind,
  viewKind,
  viewSha256,
  type UnreadDocument,
} from "./source.ts";
import type {
  BuiltFrom,
  FieldValue,
  Fields,
  FilterTerm,
  Provenance,
  SidecarFields,
} from "./store.ts";

export type { Provenance } from "./store.ts";
import { toBase64, waitForJob } from "./portable.ts";
export { fromBase64, toBase64, waitForJob } from "./portable.ts";
import { transcriberNotNamed } from "./transcriber.ts";

/** Which embedder built the vectors. */
export interface EmbedderIdentity {
  id: string;
  revision: string;
  dimension: number;
  paid: boolean;
}

/** One vector space of an index: its embedder and what it takes in. */
export type SpaceDescription = EmbedderIdentity & {
  inputs: EmbedderInput[];
  /** Present when a hosted space embeds a search's words with a local copy of its model. */
  localQueries?: true;
  /** A hosted space's route, model, key variable name (never the key) and published prices. */
  hosted?: HostedDescriptor & { prices: Pick<PriceRow, "input" | "unit" | "usd" | "source">[] };
};

/**
 * What an index is: its backend, collection, embedder (the first space, which takes images and
 * text), every space, the media it ranks, its transcriber if any, and declared fields.
 */
export interface IndexDescription {
  backend: string;
  collection: string;
  embedder: EmbedderIdentity;
  spaces: SpaceDescription[];
  media: MediaKind[];
  transcriber?: {
    id: string;
    revision: string;
    paid?: true;
    leavesMachine?: true;
    language?: string;
  };
  fields: Fields;
  /** Converter ids the collection's settings name; a hosted converter runs only when named here or in the call. */
  convertWith?: string[];
}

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

/** A write an ingest job does: the job to wait for. */
export interface Queued {
  job: string;
}

/** What a sync wrote. `needed` lists the ids whose content the backend still wants. */
export interface SyncWritten {
  /** Files, sidecars and individual fields omitted during sync. */
  leftOut?: ListingOmission[];
  needed: string[];
  /** Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed. */
  unread?: UnreadDocument[];
  /** How many documents a job could not index; `errors` lists them. */
  failed?: number;
  /** The documents a job could not index. */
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
}

export type SyncResult = SyncWritten | SyncQueued;

/** `syncSource` with `wait: false` against an index that queues: the jobs still to finish. */
export interface SourceSyncQueued {
  jobs: string[];
  /** Files, sidecars and individual fields omitted during sync. */
  leftOut?: ListingOmission[];
  unread?: UnreadDocument[];
}

export type SourceSyncResult = SyncWritten | SourceSyncQueued;

/** What a hosted space's pending work costs: a figure, or `"unknown"` where the price is unpublished or the work unmeasured; never 0 for lack of knowledge. */
export type Price = { usd: number } | "unknown";

/** Conversion work a sync would run, forecast without converting. */
export interface ConversionForecast {
  /** Files that would be converted: no conversion of them by their converter's current revision is kept. */
  files: number;
  /** Their pages, as each converter counts or estimates them. */
  pages: number;
  /** Conversions a hosted converter would run, by converter; it runs only when named. */
  hosted: { converter: string; files: number; pages: number; price: Price }[];
  /** The ids of the documents that would be converted. */
  ids: string[];
}

/** Pages a sync would have a service capture, counted without asking it. */
export interface CaptureForecast {
  /** The service's id. */
  service: string;
  pages: number;
  /** What the service charges for them. */
  price: Price;
  /** The ids of the documents that would be captured. */
  ids: string[];
}

/** A service that captured web pages. */
export interface CaptureService {
  id: string;
  /** True when it was sent the pages' addresses. */
  leavesMachine: boolean;
  /** The terms under which it keeps what it is sent. */
  retention?: Retention;
}

/** A converter that would improve results but cannot run here, and the command that installs what it needs. */
export interface MissingConverter {
  converter: string;
  peer: string;
  version: string;
  install: string;
  reason?: string;
}

/** A warning or failure one file's conversion reported. */
export interface ConversionWarning {
  id: string;
  code: string;
  message: string;
  converter?: string;
  /** Structured facts about the warning, e.g. the baseline piece a fix needs. */
  details?: Record<string, unknown>;
}

/** A conversion made by an older revision of its converter. */
export interface StaleConversion {
  id: string;
  converter: string;
  revision: string;
  current: string;
  reason: "converter_revised";
  message: string;
}

/** What a source's conversions report. */
export interface ConversionStatus {
  /** The converters that can run here. */
  converters: string[];
  missing: MissingConverter[];
  warnings: ConversionWarning[];
  stale: StaleConversion[];
  /** The retention terms each hosted converter that converted documents worked under: "provider-terms" if any of its conversions did. Absent when none ran. */
  retention?: { converter: string; retention: Retention }[];
}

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
  transcribeS: number;
  fingerprint: string;
  /** Present when the source converts; counted before any conversion runs. */
  conversion?: ConversionForecast;
  /** Present when a named service captures the source's pages. They are in `needed`; what embedding them takes is not counted, nor is this price part of `price`. */
  capture?: CaptureForecast;
}

export interface FindQuery extends ReadOptions {
  mode?: "hybrid" | "keyword" | "vector";
  minScore?: number;
  cursor?: string;
  include?: "documentText"[];
  /** The most passages each hit lists in `passages`, 1 to 20. Absent, a hit has only its `text`. */
  passages?: number;
  /**
   * The most characters of `context` each hit carries, up to 200,000: the text around the places
   * that matched. Absent or 0, a hit has only its `text`.
   */
  context?: number;
  /** findAcross requests extra results while retaining the caller's limit and example grouping. */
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

export type { SignalName } from "./find.ts";

/** One ranking that placed a hit; `space` names a vector ranking's space, `example` the example's position in `like`. */
export interface Signal {
  signal: SignalName;
  space?: string;
  example?: number;
  rank: number;
  score: number;
}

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
}

export interface PutWritten {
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

/**
 * A document a job fetches when it runs: from a public `https` URL, or by content hash from the
 * index's blob source. Everything but the body is as in `PutDocument`.
 */
export type SourceReference = Omit<
  PutDocument,
  "markdown" | "bytes" | "file" | "document" | "assetBytes" | "screenshot" | "mediaType"
> & { mediaType: string } & ({ url: string } | { sha256: string });

export interface IngestRequest extends PutOptions {
  documents: PutDocument | SourceReference | (PutDocument | SourceReference)[];
  /** Starts a new run of the same documents: the same runId and documents give the same job while its result stands; it is not an idempotency key. */
  runId?: string;
}

/** An ingest job: its documents counted by the state each one is in. */
export interface IngestJobStatus {
  job: string;
  collection: string;
  /** `failed` when the job ended with at least one failed document; the others are committed. */
  outcome: "running" | "paused" | "cancelled" | "committed" | "failed";
  total: number;
  /** Processed, and waiting for the writer to publish them. */
  embedded: number;
  /** Published. `removed` of them were removals. */
  committed: number;
  removed: number;
  failed: number;
  /** Replaced by a later write of the same document before they were committed. */
  superseded: number;
  cancelled: number;
  /** What the hosted spaces' work costs, once counted; always before any of it is spent. */
  price?: Price;
  embeddedImages: number;
  embeddedTexts: number;
  embeddedAudio: number;
  embeddedVideo: number;
  transcribedS: number;
  /** Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed. */
  unread?: UnreadDocument[];
  errors: {
    id: string;
    error: { code: GroveIndexErrorCode | (string & {}); message: string; hint?: string };
  }[];
  /** Why no document can be processed right now. The job goes on when this passes. */
  blocked?: { code: GroveIndexErrorCode | (string & {}); message: string; hint?: string };
}

export type IngestJobAction = "pause" | "resume" | "cancel";

export type { RemovalStatus } from "./removal.ts";

/** Document ids, or a nonempty conjunction of declared field filters. */
export type DocumentSelector = string | string[] | { filter: FilterTerm[] };

export interface PatchResult {
  /** The indexed documents it changed. */
  patched: number;
  /** The documents of jobs, not indexed yet, that get the fields once they are. */
  queued: number;
}

/** The documents to remove. `all` takes the whole collection, whoever added its documents. */
export type RemoveSelector = DocumentSelector | { all: true };

export interface RemoveResult {
  /** The indexed documents it removed. */
  removed: number;
  /** The documents of jobs, not indexed yet, that it took back. */
  queued: number;
  /** When they were removed. Every copy is gone once `status().removal` is complete, or names a later time. */
  at: string;
  /**
   * Set when the index keeps a copy in a bucket that does not have the removal yet: searches no
   * longer find the documents, and a restore of the copy still would. The job with this id is done
   * once the copy has the removal.
   */
  job?: string;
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
  /** Internal paging information for findAcross. Only unranked results have a total. */
  merge?: { limit: number; total?: number };
  nextCursor?: string;
  hits: IndexHit[];
  /** Set when a hosted reranker was asked; with `error`, it failed and the hits keep the order they had without it. */
  reranked?: { by: string; error?: string };
  /** Spaces that ranked nothing for part of the search; absent when none was left out. */
  spacesLeftOut?: SpaceLeftOut[];
  fresh: boolean;
  indexes: IndexFreshness[];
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
  text?: TextRequest;
}

export interface ListRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  offset?: number;
  limit?: number;
}

export interface ListResult {
  documents: StoredDocument[];
  nextOffset?: number;
}

export interface OutliersRequest extends ReadOptions {
  filter?: FilterTerm[];
  ids: string[];
}

export interface OutliersResult {
  members: number;
  ranking: { id: string; distance: number }[];
}

/** One way the index can decode audio, and whether it is available. */
export interface DecoderStatus {
  name: "wav" | "ffmpeg";
  found: boolean;
  path?: string;
  formats: string;
}

/** What `status` reports about one hosted space's canary. */
export interface SpaceDrift {
  space: string;
  /** Cosine between the stored canary and a fresh embedding of it; null when no canary is stored. */
  cosine: number | null;
}

export interface StatusOptions extends ReadOptions {
  /** Re-embed each hosted space's canary and report the cosine; sends the canary to each hosted service. */
  checkDrift?: boolean;
}

export type BaselinePieceName =
  "siglip2" | "text" | "reranker" | "clap" | "speech" | "ffmpeg" | "browser";

export interface BaselinePiece {
  /** Present with its pinned size; not hashed. */
  installed: boolean;
  /** The pinned version, or `not pinned` for an FFmpeg the caller names. */
  version: string;
  /** Pinned size on disk once installed. */
  bytes: number;
  title: string;
  /** Download hosts. */
  hosts: string[];
  /** Where it lives, a folder or a file. */
  path: string;
}

export interface BaselineReadiness {
  ready: boolean;
  pieces: Record<BaselinePieceName, BaselinePiece>;
}

export interface ServerRun {
  /** How many times the server stopped by itself and was started again. */
  restarts?: number;
  /** Where it runs, by the names of Cloudflare, or of another host that gives them. */
  region?: string;
  location?: string;
  /** The region it was asked to run in, only when it runs in another. */
  wantedRegion?: string;
  /** When an update failed that the server goes on without, on Cloudflare. */
  failedUpdate?: string;
}

export interface IndexStatus {
  /** The persistent store's format and last writer, once initialized. */
  format?: IndexFormat;
  collection: string;
  backend: string;
  embedder: EmbedderIdentity;
  /** The endpoint that made the stored text vectors. */
  localEndpoint?: LocalEndpoint & { dimension: number };
  recordedEmbedder: { id: string; revision: string; dimension: number } | null;
  documents: number;
  /** Whether every copy of removed documents is gone from the store. */
  removal?: RemovalStatus;
  /**
   * Set when the disk of an index folder is almost full, with its free bytes. Make room: with
   * still fewer, saves fail with `disk_full`.
   */
  disk?: { freeBytes: number; low: boolean };
  /**
   * The index's copy in a bucket, on the server that publishes it. `writer` is false once another
   * server has taken the copy over: this one then takes no saves. `lacking` counts the saves,
   * patches and removals made here that the copy does not hold yet, and `error` says why the last
   * publish failed, while it is tried again.
   */
  copy?: { writer: boolean; lacking: number; error?: { code: string; message: string } };
  builtFrom: BuiltFrom | null;
  fresh: boolean;
  /**
   * Recordings whose words came from another speech model or language than this index hears with now. A sync reads
   * the source's again. `pushed` of them were pushed, so put those again: `pushedIds` holds the first 100.
   */
  heardOtherwise?: { documents: number; pushed: number; pushedIds: string[] };
  /** What a server knows of its own run, when what runs it says so. */
  server?: ServerRun;
  /** The audio decoders, when the index takes audio. */
  decoders?: DecoderStatus[];
  /** This machine's local baseline, as `gidx setup` installs it; added by the folder surfaces. */
  baseline?: BaselineReadiness;
  /** Last provider recorded for each local model in this folder surface's models directory. */
  providers?: Providers;
  /** Files and folders of this folder left out because their names start with a dot, when there are any. */
  hidden?: { files: number; folders: number };
  /** The source's conversions, when it converts. */
  conversion?: ConversionStatus;
  /** The retention terms each hosted embedder and converter this index used worked under; absent when none is hosted. */
  retention?: { kind: "embedder" | "converter"; id: string; retention: Retention }[];
  /** The services that captured web pages with this machine's state directory; added by the folder surfaces, absent when there are none. */
  captureServices?: CaptureService[];
  /** One entry per hosted space, only when `checkDrift` was asked. */
  drift?: SpaceDrift[];
}

export interface Index {
  /** Check a persistent root before serving even configuration-only requests. Wrappers forward this check. */
  format?(options?: ReadOptions): Promise<IndexFormat | undefined>;
  /** Local source preparation only. Never sent to a server. */
  readonly passageModel?: PassageModel | undefined;
  /** Open existing tables and load the collection's query models. */
  warm(options?: ReadOptions): Promise<Record<string, never>>;
  /** Probe live store and model state without starting a load. */
  ready?(options?: ReadOptions): Promise<boolean>;
  describe(options?: ReadOptions): Promise<IndexDescription>;
  /** The collections of the store this index lives in, sorted by name: each with the store's spaces, its document count and built-from. */
  collections(options?: ReadOptions): Promise<CollectionInfo[]>;
  sync(request: SyncRequest): Promise<SyncResult>;
  pending(request: SyncRequest & ReadOptions): Promise<PendingResult>;
  /** Which of the given view hashes of one kind this index already holds vectors for, so they need not be sent; under a transcriber, no audio view is held. */
  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult>;
  get(request: GetRequest): Promise<StoredDocument | null>;
  list(request?: ListRequest): Promise<ListResult>;
  hasMedia?(request: ReadOptions & { sha256: string; filter?: FilterTerm[] }): Promise<boolean>;
  find(query: FindQuery): Promise<FindResult>;
  /** Runs a query over several indexes at once, when one request can reach them all. */
  findTogether?(indexes: Index[], query: FindQuery): Promise<FindResult> | undefined;
  /** The vector an example ranks by in one space (the first when absent), or null when this index has none (no such document, or under a paid embedder no such media). With `embedQuery`, a hosted (paid) space embeds an image or audio example, sending it to that service; otherwise it answers only from stored vectors. */
  exampleVector(
    example: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
  ): Promise<number[] | null>;
  /** Every listed document ranked by its stored vector, most distant first, uncut; an unindexed id is skipped. */
  outliers(request: OutliersRequest): Promise<OutliersResult>;
  status(options?: StatusOptions): Promise<IndexStatus>;
  /** Indexes documents under their own ids, replacing any pushed under the same id; unchanged ones are not rewritten. */
  put(documents: PutDocument | PutDocument[], options?: PutOptions): Promise<PutResult>;
  /** Records a durable job for documents given inline, by URL or by hash. Absent without a queue. */
  submit?(request: IngestRequest): Promise<IngestJobStatus>;
  /** A job's state, or a `not_found` error for an unknown one. */
  job?(id: string): Promise<IngestJobStatus>;
  controlJob?(id: string, action: IngestJobAction): Promise<IngestJobStatus>;
  /** Sets declared fields on matching documents of any origin without converting or embedding. */
  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult>;
  /**
   * Removes matching pushed documents, or the whole collection. Refuses explicit ids of another
   * origin. Both mutations skip unknown ids. Searches stop finding the documents at once, and every
   * copy goes some minutes later: `status().removal` says when.
   */
  remove(selector: RemoveSelector): Promise<RemoveResult>;
}

const signalKey = (s: Signal): string => `${s.signal}:${s.space ?? ""}:${s.example ?? ""}`;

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
  "words-audio": 1,
  "words-text": 2,
  "words-fulltext": 3,
  example: 4,
};

type Searchable = Pick<IndexDescription, "backend"> & {
  spaces: { id: string; revision: string }[];
};

const spaceLabels = (d: Searchable): string[] =>
  d.spaces.map((x) => `${x.id}@${x.revision}`).sort();

// A tenant read slot covers the entire fan-out, including siblings of a failed request.
async function settleReads<T>(reads: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(reads);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

const isForbidden = (error: unknown) =>
  error instanceof GroveIndexError && error.code === "forbidden";

/** What an index searches in. A key that may not describe it learns this from a find. */
async function searchable(index: Index): Promise<Searchable> {
  try {
    return await index.describe(readOptions());
  } catch (error) {
    if (!isForbidden(error)) throw error;
    const [found] = (await index.find({ limit: 1, ...readOptions() })).indexes;
    if (!found?.spaces) throw error;
    return { backend: found.backend, spaces: found.spaces };
  }
}

/** One query across several indexes, each any implementation; rankings fuse per input, then across inputs with equal weight, ties keeping index order. */
export async function findAcross(indexes: Index[], query: FindQuery): Promise<FindResult> {
  return withDeadline(query, () => searchIndexes(indexes, query));
}

async function searchIndexes(indexes: Index[], query: FindQuery): Promise<FindResult> {
  let page = searchPage(query);
  const [first] = indexes;
  if (first === undefined) return { hits: [], fresh: true, indexes: [] };
  if (indexes.length === 1) return first.find({ ...query, ...readOptions() });

  const together = first.findTogether?.(indexes, { ...query, ...readOptions() });
  if (together) return together;
  const described = await settleReads(indexes.map(searchable));
  const access = query.filter?.filter((term) => term.access);
  const base = described[0]!;
  for (const d of described) {
    if (JSON.stringify(spaceLabels(d)) !== JSON.stringify(spaceLabels(base))) {
      if (access?.length) {
        throw new GroveIndexError("embedder_changed", "The indexes use different embedders.");
      }
      throw new GroveIndexError(
        "embedder_changed",
        `The indexes were built by different embedders: ${spaceLabels(base).join(", ")} and ${spaceLabels(d).join(", ")}.`,
        { details: { embedders: described.map((x) => spaceLabels(x).join(", ")) } },
      );
    }
  }

  const examples = query.like === undefined ? [] : [query.like].flat();
  const resolved: Example[] = [];
  const callerOf: number[] = [];
  for (const [position, example] of examples.entries()) {
    if ("vector" in example) {
      resolved.push(example);
      callerOf.push(position);
      continue;
    }
    let found = false;
    let refused: unknown;
    for (const space of base.spaces) {
      for (const index of indexes) {
        const vector = await index
          .exampleVector(example, space.id, {
            ...readOptions(),
            ...(query.embedQuery === true && { embedQuery: true }),
            ...(access?.length && { filter: access }),
          })
          .catch((error) => {
            // Another index may hold the example.
            if (!isForbidden(error)) throw error;
            refused = error;
            return null;
          });
        if (vector === null) continue;
        resolved.push({ vector, space: space.id });
        callerOf.push(position);
        found = true;
        break;
      }
    }
    if (!found) {
      if (refused) throw refused;
      throw new GroveIndexError(
        "invalid_input",
        `No indexed media for ${JSON.stringify(example)}.`,
        { details: { example } },
      );
    }
  }

  const { limit } = page;
  const pool = poolFor(limit);
  // Each request to a server respects the page limit. Apply the score floor only after fusion.
  const unranked = !query.words?.trim() && !resolved.length;
  const results = await settleReads(
    indexes.map(async (index, at) => {
      const local = described[at]?.backend === "local";
      const request = {
        ...query,
        ...readOptions(),
        minScore: unranked ? query.minScore : undefined,
        cursor: undefined,
        passages: unranked ? query.passages : undefined,
        context: unranked ? query.context : undefined,
        like: resolved.length === 0 ? undefined : resolved,
        limit: local && !unranked ? pool : query.limit,
        merge: { limit: local ? limit : query.limit, examples: callerOf },
      };
      const result = await index.find(request);
      if (unranked) return { ...result, index, request };
      const hits = [...result.hits];
      let cursor = result.nextCursor;
      while (cursor !== undefined && hits.length < pool) {
        const next = await index.find({ ...request, ...readOptions(), cursor });
        if (!next.hits.length) break;
        hits.push(...next.hits);
        cursor = next.nextCursor;
      }
      return { ...result, index, request, hits: hits.slice(0, pool) };
    }),
  );
  const fresh = results.every((r) => r.fresh);
  const freshness = results.flatMap((r) => r.indexes);
  const leftOut = new Map<string, SpaceLeftOut>();
  for (const r of results)
    for (const l of r.spacesLeftOut ?? [])
      leftOut.set(JSON.stringify([l.space, l.input, l.reason]), l);
  const left = leftOut.size > 0 ? { spacesLeftOut: [...leftOut.values()] } : {};

  if (query.limit === undefined) {
    const effective = Math.min(limit, ...results.map((r) => r.merge?.limit ?? limit));
    page = searchPage({ ...query, limit: effective });
  }

  if (unranked) {
    const hits: IndexHit[] = [];
    let skip = page.offset;
    for (const [at, result] of results.entries()) {
      const total = result.merge?.total;
      if (total !== undefined && skip >= total) {
        skip -= total;
        continue;
      }
      let chunk: FindResult = result;
      // Built-in indexes report the count, so a deep page never replays earlier pages.
      if (total !== undefined && skip > 0) {
        chunk = await result.index.find({
          ...result.request,
          ...readOptions(),
          cursor: String(skip),
        });
        skip = 0;
      }
      for (;;) {
        const start = Math.min(skip, chunk.hits.length);
        skip -= start;
        const end = start + page.limit - hits.length;
        for (const hit of chunk.hits.slice(start, end))
          hits.push({ ...hit, rank: page.offset + hits.length + 1 });
        if (hits.length === page.limit) {
          const more =
            chunk.nextCursor !== undefined ||
            end < chunk.hits.length ||
            results.slice(at + 1).some((r) => r.hits.length);
          return {
            hits,
            ...left,
            fresh,
            indexes: freshness,
            ...(more && { nextCursor: String(page.offset + hits.length) }),
          };
        }
        if (!chunk.nextCursor || !chunk.hits.length) break;
        chunk = await result.index.find({
          ...result.request,
          ...readOptions(),
          cursor: chunk.nextCursor,
        });
      }
    }
    return { hits, ...left, fresh, indexes: freshness };
  }

  const all = results.flatMap((r, at) => r.hits.map((hit) => ({ hit, at })));
  /** One page, with its hits' passages and context, which are looked up only for the hits returned. */
  const answer = async (merged: IndexHit[]): Promise<FindResult> => {
    const found = page.slice(merged);
    if (query.passages !== undefined || query.context) {
      const holder = new Map(
        all.map(({ hit, at }) => [JSON.stringify([hit.collection, hit.id]), at]),
      );
      const held = found.hits.map((hit) => holder.get(JSON.stringify([hit.collection, hit.id])));
      const lists = await settleReads(
        results.map(async ({ index, request }, at) => {
          const ids = found.hits.flatMap((hit, i) => (held[i] === at ? [hit.id] : []));
          if (!ids.length) return new Map<string, IndexHit>();
          const { hits } = await index.find({
            ...request,
            ...readOptions(),
            include: undefined,
            passages: query.passages,
            context: query.context,
            filter: [...(request.filter ?? []), { field: "id", op: "in", value: ids }],
            limit: ids.length,
          });
          return new Map(hits.map((hit) => [hit.id, hit]));
        }),
      );
      found.hits = found.hits.map((hit, i) => {
        const { passages, context } = lists[held[i]!]?.get(hit.id) ?? {};
        const own = passages?.filter((p) => p.view === hit.view) ?? [];
        return {
          ...hit,
          ...(passages && { passages: [...own, ...passages.filter((p) => p.view !== hit.view)] }),
          ...(context && { context }),
        };
      });
    }
    return { ...found, ...left, fresh, indexes: freshness };
  };
  const ranked = (hits: IndexHit[]): IndexHit[] => hits.map((h, i) => ({ ...h, rank: i + 1 }));

  if (!all.some((a) => a.hit.signals.length > 0)) {
    const hits = all.map((a, i) => ({ ...a.hit, rank: i + 1, signals: [] }));
    return answer(hits);
  }

  const keys = new Map<string, Signal>();
  for (const { hit } of all) for (const s of hit.signals) keys.set(signalKey(s), s);
  if (results.filter((r) => r.hits.length > 0).length === 1) {
    // A lone ranking is raw locally, but merged scores have always been reciprocal ranks.
    const hits = all.map(({ hit }, i) =>
      keys.size === 1 ? { ...hit, score: 1 / (RRF_K + i + 1) } : hit,
    );
    return answer(hits);
  }

  const docKey = (h: IndexHit): string => `${h.collection}\0${h.id}`;
  const origin = new Map<string, { at: number; rank: number }>();
  for (const { hit, at } of all) {
    const known = origin.get(docKey(hit));
    if (known === undefined || at < known.at || (at === known.at && hit.rank < known.rank)) {
      origin.set(docKey(hit), { at, rank: hit.rank });
    }
  }
  const byOrigin = (a: IndexHit, b: IndexHit): number => {
    const x = origin.get(docKey(a)) as { at: number; rank: number };
    const y = origin.get(docKey(b)) as { at: number; rank: number };
    return x.at - y.at || x.rank - y.rank;
  };
  const fuse = (lists: IndexHit[][]): IndexHit[] =>
    ranked(fuseHits(lists).sort((a, b) => b.score - a.score || byOrigin(a, b)));

  const spaceIndex = (name: string | undefined): number =>
    base?.spaces.findIndex((x) => x.id === name) ?? -1;
  const ordered = [...keys.values()].sort(
    (a, b) =>
      SIGNAL_ORDER[a.signal] - SIGNAL_ORDER[b.signal] ||
      spaceIndex(a.space) - spaceIndex(b.space) ||
      (a.example ?? 0) - (b.example ?? 0),
  );
  const lists = ordered.map((key) => {
    const carrying: { hit: IndexHit; signal: Signal; at: number }[] = [];
    for (const { hit, at } of all) {
      const signal = hit.signals.find((s) => signalKey(s) === signalKey(key));
      if (signal !== undefined) carrying.push({ hit, signal, at });
    }
    carrying.sort(
      (a, b) => b.signal.score - a.signal.score || a.at - b.at || a.signal.rank - b.signal.rank,
    );
    return carrying.map(({ hit, signal }, i) => ({
      ...hit,
      signals: [{ ...signal, rank: i + 1 }],
    }));
  });
  const requested: { example?: number }[] = [];
  if (query.words?.trim()) requested.push({});
  examples.forEach((_, example) => requested.push({ example }));
  const fused = fuseGroups(
    ordered,
    (at) => fuse(at.map((i) => lists[i] as IndexHit[])),
    fuse,
    requested,
  );
  return answer(ranked(fused));
}

function listing(docs: SourceDocument[]): SyncDocument[] {
  return docs.map((d) => {
    const entry: SyncDocument = { id: d.id, uri: d.uri, version: d.version };
    if (d.text !== undefined) entry.text = d.text;
    if (d.textInViews !== undefined) entry.textInViews = d.textInViews;
    if (d.passageTitle !== undefined) entry.passageTitle = d.passageTitle;
    if (d.fields !== undefined) entry.fields = d.fields;
    if (d.sidecar !== undefined) entry.sidecar = d.sidecar;
    if (d.provenance !== undefined) entry.provenance = d.provenance;
    return entry;
  });
}

/** A loaded view as sent: its media as base64 only when `withMedia`; its text and anchor always. */
function syncView(v: LoadedView, withMedia: boolean): SyncView {
  const out: SyncView = { view: v.view, kind: viewKind(v), sha256: viewSha256(v) };
  if (v.anchor !== undefined) out.anchor = v.anchor;
  const pixels = v.pixels ?? (v.image === undefined ? undefined : imagePixels(v.image));
  if (pixels !== undefined) out.pixels = pixels;
  const media = v.audio ?? v.video;
  const seconds =
    v.anchor !== undefined && "startS" in v.anchor
      ? undefined
      : (v.seconds ??
        (media === undefined || media.length === 0 ? undefined : mediaSeconds(media)));
  if (seconds !== undefined) out.seconds = seconds;
  if (withMedia && v.image !== undefined) out.image = toBase64(v.image);
  if (withMedia && v.audio !== undefined) out.audio = toBase64(v.audio);
  if (withMedia && v.video !== undefined) out.video = toBase64(v.video);
  if (v.text !== undefined) out.text = v.text;
  if (v.plain !== undefined) out.plain = v.plain;
  if (v.context !== undefined) out.context = v.context;
  return out;
}

async function loadContent(
  index: Index,
  source: Source,
  doc: SourceDocument,
  includeBytes: boolean,
  leftOut?: ListingOmission[],
  unread?: Map<string, UnreadDocument>,
): Promise<SyncContent | undefined> {
  try {
    const loaded = await source.load(doc, index.passageModel);
    if (loaded.problem)
      unread?.set(doc.id, {
        id: doc.id,
        code: loaded.problem.code,
        message: loaded.problem.message,
      });
    return {
      sha256: loaded.sha256 ?? sha256Hex(loaded.bytes),
      views: loaded.views.map((v) => syncView(v, includeBytes)),
    };
  } catch (error) {
    if (!(error instanceof SourceOmitted)) throw error;
    leftOut?.push(error.omission);
    return undefined;
  }
}

export interface SyncSourceOptions {
  rebuild?: boolean;
  batch?: number;
  transcriber?: string;
  wait?: boolean;
}

/**
 * Syncs a source: lists it, then loads and sends only the documents the backend asks for. A backend
 * that queues them is waited for, unless `wait` is false; then `jobs` names what is left to finish.
 */
export async function syncSource(
  index: Index,
  source: Source,
  o?: SyncSourceOptions & { wait?: true },
): Promise<SyncWritten>;
export async function syncSource(
  index: Index,
  source: Source,
  o?: SyncSourceOptions,
): Promise<SourceSyncResult>;
export async function syncSource(
  index: Index,
  source: Source,
  o: SyncSourceOptions = {},
): Promise<SourceSyncResult> {
  if ((await source.clean?.()) === false) {
    throw new GroveIndexError(
      "source_unclean",
      "The source has uncommitted changes, so an index built from it would not match any commit.",
      { hint: "Commit or stash the changes, then index again." },
    );
  }
  const described = await index.describe();
  const leftOut: ListingOmission[] = [];
  const unread = new Map<string, UnreadDocument>();
  const collect = (item: ListingOmission) => leftOut.push(item);
  const docs = await source.list(collect, collect);
  // The first request carries no content, so a gated transcriber's refusal could come only after
  // a rebuild had emptied the collection: ask pending() first whether the sync would run it.
  const t = described.transcriber;
  if (t !== undefined && (t.paid || t.leavesMachine) && o.transcriber !== t.id) {
    const work = await pendingListing(index, source, docs, o);
    if (work.transcribeS > 0) throw transcriberNotNamed(t);
  }
  const head = await source.head?.();
  let documents = listing(docs);
  const byId = new Map(docs.map((d) => [d.id, d]));
  const batch = Math.max(1, o.batch ?? 64);

  const first: SyncRequest = { documents };
  if (head !== undefined) first.head = head;
  if (o.rebuild !== undefined) first.rebuild = o.rebuild;
  if (source.origin !== undefined) first.origin = source.origin;
  if (o.transcriber !== undefined) first.transcriber = o.transcriber;
  let result = await index.sync(first);
  const total: SyncWritten = {
    needed: [],
    written: 0,
    removed: 0,
    embeddedImages: 0,
    embeddedTexts: 0,
    embeddedAudio: 0,
    embeddedVideo: 0,
    transcribedS: 0,
  };
  const jobs: string[] = [];
  const add = (r: SyncResult) => {
    if ("job" in r) {
      jobs.push(r.job);
      return;
    }
    for (const item of r.unread ?? []) unread.set(item.id, item);
    if (r.failed) total.failed = (total.failed ?? 0) + r.failed;
    if (r.errors) total.errors = [...(total.errors ?? []), ...r.errors];
    total.written += r.written;
    total.removed += r.removed;
    total.embeddedImages += r.embeddedImages;
    total.embeddedTexts += r.embeddedTexts;
    total.embeddedAudio += r.embeddedAudio;
    total.embeddedVideo += r.embeddedVideo;
    total.transcribedS += r.transcribedS;
  };
  add(result);

  while ((result.needed ?? []).length > 0) {
    const needed = result.needed ?? [];
    const ids = needed.slice(0, batch);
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
      const loaded = await loadContent(index, source, doc, true, leftOut, unread);
      if (loaded === undefined) byId.delete(id);
      else content.set(id, loaded);
    }
    if (byId.size !== documents.length) documents = documents.filter((d) => byId.has(d.id));
    const request: SyncRequest = {
      documents: documents.map((d) => {
        const c = content.get(d.id);
        return c === undefined ? d : { ...d, content: c };
      }),
    };
    if (head !== undefined) request.head = head;
    if (source.origin !== undefined) request.origin = source.origin;
    if (o.transcriber !== undefined) request.transcriber = o.transcriber;
    result = await index.sync(request);
    add(result);
    if (ids.every((id) => (result.needed ?? []).includes(id))) {
      throw new GroveIndexError(
        "invalid_input",
        "The index asked again for content it was just given.",
        {
          details: { ids },
        },
      );
    }
  }
  await source.forget?.({ rebuild: o.rebuild === true });
  const unreadList = unread.size ? [...unread.values()] : undefined;
  if (o.wait === false && jobs.length) {
    return {
      jobs,
      ...(leftOut.length && { leftOut }),
      ...(unreadList && { unread: unreadList }),
    };
  }
  for (const id of jobs) {
    const done = await waitForJob(index, id);
    total.written += done.committed - done.removed;
    total.removed += done.removed;
    total.embeddedImages += done.embeddedImages;
    total.embeddedTexts += done.embeddedTexts;
    total.embeddedAudio += done.embeddedAudio;
    total.embeddedVideo += done.embeddedVideo;
    total.transcribedS += done.transcribedS;
    if (done.failed) {
      total.failed = (total.failed ?? 0) + done.failed;
      total.errors = [...(total.errors ?? []), ...done.errors];
    }
  }
  if (leftOut.length) total.leftOut = leftOut;
  if (unreadList) total.unread = unreadList;
  return { ...total, needed: result.needed ?? [] };
}

/** Counts a source's pending work: sends hashes, view names, anchors and texts, never image or audio bytes. */
export async function pendingSource(
  index: Index,
  source: Source,
  o: ReadOptions & { rebuild?: boolean } = {},
): Promise<PendingResult> {
  return withDeadline(o, async () => {
    if (!source.forecastCaptures) return pendingListing(index, source, await source.list(), o);
    const { docs, capture } = await source.forecastCaptures();
    const work = await pendingListing(index, source, docs, o);
    return { ...work, needed: [...work.needed, ...capture.ids], capture };
  });
}

async function pendingListing(
  index: Index,
  source: Source,
  docs: SourceDocument[],
  o: { rebuild?: boolean },
): Promise<PendingResult> {
  const documents = listing(docs);
  const request: SyncRequest = { documents };
  if (o.rebuild !== undefined) request.rebuild = o.rebuild;
  if (source.origin !== undefined) request.origin = source.origin;
  const first = await index.pending({ ...request, ...readOptions() });
  const needed = new Set(first.needed);
  checkDeadline();
  const forecast = source.forecastConversions
    ? await source.forecastConversions(docs.filter((d) => needed.has(d.id)))
    : undefined;
  const withForecast = (r: PendingResult): PendingResult =>
    forecast === undefined ? r : { ...r, conversion: forecast };
  if (first.needed.length === 0) return withForecast(first);

  const converting = new Set(forecast?.ids);
  const withContent: SyncDocument[] = [];
  for (const [i, doc] of docs.entries()) {
    const entry = documents[i] as SyncDocument;
    if (!needed.has(doc.id) || converting.has(doc.id)) {
      withContent.push(entry);
      continue;
    }
    checkDeadline();
    const content = await loadContent(index, source, doc, false);
    if (content !== undefined) withContent.push({ ...entry, content });
  }
  const second: SyncRequest = { documents: withContent };
  if (o.rebuild !== undefined) second.rebuild = o.rebuild;
  if (source.origin !== undefined) second.origin = source.origin;
  return withForecast(await index.pending({ ...second, ...readOptions() }));
}
