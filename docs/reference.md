# Library reference

Every export of `@clockgrove/groveindex`, as TypeScript declares it. [Use the library](library.md) explains how they work together. `pnpm reference` writes this page for each release.

## Open an index

### GroveIndexClient

```ts
class GroveIndexClient<Options extends GroveIndexClientOptions = GroveIndexClientOptions>
  implements Index
{
  /** Socket clients own their connection. URL clients use the caller's fetch. */
  readonly close: Options extends {
    socketPath: string;
  }
    ? () => Promise<void>
    : (() => Promise<void>) | undefined;
  constructor(o: Options);
  warm(options?: ReadOptions): Promise<Record<string, never>>;
  collections(options?: ReadOptions): Promise<CollectionInfo[]>;
  /** The snapshots of the server's index, the newest first. */
  snapshots(options?: ReadOptions): Promise<Snapshots>;
  /**
   * Has the server take a snapshot of its index, and answers the id once that has begun.
   * `snapshots` lists it once it is whole. It is kept `keepDays`, or as long as the server says.
   */
  takeSnapshot(options?: { keepDays?: number }): Promise<string>;
  /**
   * Has the server set its index back to a snapshot, by its id or `latest`, and answers once that
   * has begun. What was removed since stays removed, unless `bringBack` is set. The server starts
   * again when it is made; `copy.restored` of the status then has this id and lists what is not in
   * the index. When it failed, nothing was changed and `snapshots` has the error.
   */
  restoreSnapshot(
    id: string,
    options?: {
      bringBack?: boolean;
    },
  ): Promise<{
    id: string;
    snapshot: string;
  }>;
  /** Deletes a snapshot. */
  deleteSnapshot(id: string): Promise<void>;
  describe(options?: ReadOptions): Promise<IndexDescription>;
  status(options?: StatusOptions): Promise<IndexStatus>;
  /**
   * Indexes documents. A large put, or one with a document given by `url`, answers with only a
   * `job` to wait for (status 202); otherwise it answers what it wrote.
   */
  put(documents: ClientDocument | ClientDocument[], options?: PutOptions): Promise<PutResult>;
  submit(request: IngestRequest): Promise<IngestJobStatus>;
  job(id: string, options?: ReadOptions): Promise<IngestJobStatus>;
  controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus>;
  reindex(options?: ReadOptions): Promise<ReindexPlan>;
  controlReindex(action: ReindexAction): Promise<ReindexStatus>;
  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult>;
  remove(selector: RemoveSelector): Promise<RemoveResult>;
  pending(request: SyncRequest & ReadOptions): Promise<PendingResult>;
  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult>;
  /** Asks for more ids than a server takes at once in several requests, within one deadline. */
  heldDocuments(request: HeldDocumentsRequest): Promise<HeldDocumentsResult>;
  get(request: GetRequest): Promise<StoredDocument | null>;
  list(request?: ListRequest): Promise<ListResult>;
  find(query: FindQuery): Promise<FindResult>;
  /** One query over several of the server's collections, ranked together. */
  findCollections(collections: string[], query: FindQuery): Promise<FindResult>;
  exampleVector(
    example: Example,
    space?: string,
    options?: ReadOptions & {
      embedQuery?: boolean;
      filter?: FilterTerm[];
    },
  ): Promise<number[] | null>;
  outliers(request: OutliersRequest): Promise<OutliersResult>;
  sync(request: SyncRequest): Promise<SyncResult>;
}
```

### openIndex

```ts
function openIndex(
  options: Extract<
    OpenIndexOptions,
    {
      backend: "local";
    }
  >,
): Promise<
  LocalIndex &
    Required<Pick<Index, "reindex" | "controlReindex">> & {
      finishRemoval(options?: { now?: boolean }): Promise<RemovalStatus>;
    }
>;
function openIndex(
  options: Extract<
    OpenIndexOptions,
    {
      backend: "server";
    }
  > & {
    socketPath: string;
  },
): Promise<
  Index & {
    close(): Promise<void>;
  }
>;
function openIndex(options: SharedOptions): Promise<
  Index & {
    close(): Promise<void>;
  }
>;
function openIndex(options: OpenIndexOptions): Promise<Index>;
```

### ClientDocument

```ts
/** A document to put: with its content, or by `url` or `sha256` for the server to read. */
type ClientDocument = Omit<PutDocument, "file"> | SourceReference;
```

### GroveIndexClientOptions

```ts
/**
 * The GroveIndex client: the index contract over HTTP. It runs wherever `fetch` does, so nothing it
 * loads may import a `node:` module; `test/integration/client.test.ts` checks that.
 */
interface GroveIndexClientOptions {
  /** The server's base URL. */
  url?: string;
  /** Node only. Supply instead of url and fetch. */
  socketPath?: string;
  /** An API key or a signed token. */
  key: string;
  /** The served collection; "default" when absent. */
  collection?: string;
  /** Used for every request in place of the global `fetch`, such as a Workers service binding's. */
  fetch?: typeof fetch;
  /** How often a request that is safe to repeat is tried again; 3 when absent. */
  retries?: number;
  /** When given, this caller embeds and sends vectors, never media; otherwise the server embeds. */
  embedder?: Embedder;
  /** Further spaces after `embedder`; with `embedder`, the caller's spaces must equal the server's. */
  spaces?: Embedder[];
  /** false: a find whose query leaves `embedQuery` out asks the server to embed none of it; true when absent. */
  embedWords?: boolean;
}
```

### LocalIndex

```ts
/** An index in this process. Close it when done. */
interface LocalIndex extends Index {
  /** Maps document ids to their paths in the index's `source`. */
  localPaths(ids: string[]): Promise<Record<string, string>>;
  close(): void | Promise<void>;
}
```

### LocalIndexOptions

```ts
interface LocalIndexOptions {
  /** The backend's folder. */
  dir: string;
  /** The collection's key, chosen by the caller; "default" when absent. */
  collection?: string;
  /** The image-text space: the first of the index's spaces. */
  embedder: Embedder;
  /** Whether a find whose query leaves `embedQuery` out embeds its words in hosted spaces; true when absent. */
  embedWords?: boolean;
  /** Remove known secret formats from incoming text and query words. */
  removeSecrets?: boolean;
  /** Further spaces, each its own embedder; ids are distinct. */
  spaces?: Embedder[];
  /** The complete alternative set of embedders for a change in a folder. */
  next?: {
    embedder: Embedder;
    spaces?: Embedder[];
  };
  /** The factor on the picture model's match odds in a words query's mix; the model's own when absent. A library of mostly pictures may raise it. */
  pictureOdds?: number;
  /** Rescore the leading fused documents for local words-only queries. */
  reranker?: Reranker;
  /** Transcribes the audio of changed documents into transcript views. */
  transcriber?: Transcriber;
  /** The language the collection's speech is in; detected per document when absent. */
  language?: string;
  /** Converter ids the collection's settings name, the only way besides the call a hosted converter runs. */
  convertWith?: string[];
  fields: Fields;
  /** Where the rows live; `{ dir }` when absent. */
  store?: StoreSpec;
  /** Where a job reads a document given by its `sha256`: `<root>/sha256/<hex>`. */
  blobSource?: BlobSourceSettings;
  /** When given, find refreshes the collection from it first, never waiting for another writer. */
  source?: Source;
  /**
   * Whether what these documents were indexed from is unchanged, for an index without a source;
   * `find` and `status` report it as `fresh`. Such an index is fresh once built when absent.
   */
  unchanged?: (documents: RecordedDocument[]) => Promise<boolean>;
  readOnly?: boolean;
  /** The most bytes a pushed document's body may have; 256 MiB when absent. */
  bodyLimit?: number;
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
}
```

### OpenIndexOptions

```ts
type OpenIndexOptions =
  | SharedOptions
  | ({
      backend: "local";
    } & LocalIndexOptions)
  | ({
      backend: "server";
    } & GroveIndexClientOptions);
```

### RecordedDocument

```ts
/** What an index recorded of a source's document when it indexed it. */
interface RecordedDocument {
  id: string;
  /** The source's origin, such as `folder` or `web`. */
  origin: string;
  /** The `version` the source gave it. */
  version: string;
  /** The hash of its content, as the source gave it. */
  sha256: string;
}
```

### Reranker

```ts
/**
 * A reranker from `loadReranker` or `hostedReranker`. It scores each text against the query; a
 * higher score ranks first.
 */
interface Reranker {
  (query: string, texts: string[]): Promise<number[]>;
  /** How many of the leading documents it reorders; 10 when absent. */
  readonly documents?: number;
  /** How many passages of each document it reads; 1 when absent. The best one becomes the hit. */
  readonly passages?: number;
  /** Whether it reads each passage as plain text after its title and headings, and not the passage alone. */
  readonly headings?: boolean;
  /**
   * Whether its order and the search's count alike in the result; its order replaces the search's
   * when absent.
   */
  readonly blend?: boolean;
  /** The service the query and passages are sent to; absent for a local model. */
  readonly hosted?: {
    readonly id: string;
  };
}
```

## Search, read and write

### GroveIndexError

```ts
class GroveIndexError extends Error {
  /** A code this version defines, or one a later server defines. */
  readonly code: GroveIndexErrorCode | (string & {});
  readonly hint: string | undefined;
  readonly details: Record<string, unknown>;
  constructor(
    code: GroveIndexErrorCode | (string & {}),
    message: string,
    options?: {
      hint?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  );
}
```

### findAcross

```ts
/** One query across several indexes, local or served; rankings fuse per input, then across inputs with equal weight, ties keeping index order. */
function findAcross(indexes: Index[], query: FindQuery): Promise<FindResult>;
```

### fromBase64

```ts
function fromBase64(text: string): Uint8Array;
```

### fuseHits

```ts
/** Reciprocal Rank Fusion over hits of any collections; a document is its collection and id. */
function fuseHits(lists: IndexHit[][], k?: number): IndexHit[];
```

### inputsOf

```ts
/** The inputs an embedder takes: its `inputs`, else those its methods provide, in the order image, text, audio, video. */
function inputsOf(e: Embedder): EmbedderInput[];
```

### pendingSource

```ts
/** Counts a source's pending work: sends hashes, view names, anchors and texts, never image or audio bytes. */
function pendingSource(
  index: Index,
  source: Source,
  o?: ReadOptions & {
    rebuild?: boolean;
  },
): Promise<PendingResult>;
```

### syncSource

```ts
/**
 * Syncs a source: lists it, then loads and sends only the documents the backend asks for. A backend
 * that queues them is waited for, unless `wait` is false; then `jobs` names what is left to finish.
 */
function syncSource(
  index: Index,
  source: Source,
  o?: SyncSourceOptions & {
    wait?: true;
  },
): Promise<SyncWritten>;
function syncSource(index: Index, source: Source, o?: SyncSourceOptions): Promise<SourceSyncResult>;
```

### toBase64

```ts
function toBase64(bytes: Uint8Array): string;
```

### waitForJob

```ts
/** Waits for a job of an index: it ended, or was paused. */
function waitForJob(
  index: Index,
  job: string,
  options?: {
    signal?: AbortSignal;
  },
): Promise<IngestJobStatus>;
```

### BaselinePiece

```ts
interface BaselinePiece {
  /** Present with its pinned size; not hashed. */
  installed: boolean;
  warning?: string;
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
```

### BaselinePieceName

```ts
type BaselinePieceName = "siglip2" | "text" | "reranker" | "clap" | "speech" | "ffmpeg" | "browser";
```

### BaselineReadiness

```ts
interface BaselineReadiness {
  ready: boolean;
  pieces: Record<BaselinePieceName, BaselinePiece> & {
    cuda?: BaselinePiece;
  };
}
```

### CaptureForecast

```ts
/** Pages a sync would have a service capture, counted without asking it. */
interface CaptureForecast {
  /** The service's id. */
  service: string;
  pages: number;
  /** What the service charges for them. */
  price: Price;
  /** The ids of the documents that would be captured. */
  ids: string[];
}
```

### CaptureService

```ts
/** A service that captured web pages. */
interface CaptureService {
  id: string;
  /** True when it was sent the pages' addresses. */
  leavesMachine: boolean;
  /** The terms under which it keeps what it is sent. */
  retention?: Retention;
}
```

### ContextPiece

```ts
/** A run of a document's text. */
interface ContextPiece {
  text: string;
  /** Where it starts in the whole text, which `get` reads on from. */
  offset: number;
}
```

### ConversionForecast

```ts
/** Conversion work a sync would run, forecast without converting. */
interface ConversionForecast {
  /** Files that would be converted: no conversion of them by their converter's current revision is kept. */
  files: number;
  /** Their pages, as each converter counts or estimates them. */
  pages: number;
  /** Conversions a hosted converter would run, by converter; it runs only when named. */
  hosted: {
    converter: string;
    files: number;
    pages: number;
    price: Price;
  }[];
  /** The ids of the documents that would be converted. */
  ids: string[];
}
```

### ConversionStatus

```ts
/** What a source's conversions report. */
interface ConversionStatus {
  /** The converters that can run here. */
  converters: string[];
  missing: MissingConverter[];
  warnings: ConversionWarning[];
  stale: StaleConversion[];
  /** The retention terms each hosted converter that converted documents worked under: "provider-terms" if any of its conversions did. Absent when none ran. */
  retention?: {
    converter: string;
    retention: Retention;
  }[];
}
```

### ConversionWarning

```ts
/** A warning or failure one file's conversion reported. */
interface ConversionWarning {
  id: string;
  code: string;
  message: string;
  converter?: string;
  /** Structured facts about the warning, e.g. the baseline piece a fix needs. */
  details?: Record<string, unknown>;
}
```

### DecoderStatus

```ts
/** One way the index can decode audio, and whether it is available. */
interface DecoderStatus {
  name: "wav" | "ffmpeg";
  found: boolean;
  path?: string;
  formats: string;
}
```

### DocumentSelector

```ts
/** Document ids, or a nonempty conjunction of declared field filters. */
type DocumentSelector =
  | string
  | string[]
  | {
      filter: FilterTerm[];
    };
```

### EmbedderIdentity

```ts
/** Which embedder built the vectors. */
interface EmbedderIdentity {
  id: string;
  revision: string;
  dimension: number;
  paid: boolean;
}
```

### Example

```ts
/**
 * A stored document by id or URI, an image's or an audio clip's encoded bytes as base64, or a
 * vector in the named space (the first space when absent).
 */
type Example =
  | {
      sha256: string;
    }
  | {
      id: string;
    }
  | {
      uri: string;
    }
  | {
      image: string;
    }
  | {
      audio: string;
    }
  | {
      vector: number[];
      space?: string;
    };
```

### FindQuery

```ts
interface FindQuery extends ReadOptions {
  mode?: "hybrid" | "keyword" | "vector";
  minScore?: number;
  /** Keep at most this many hits per declared field value across all pages, after reranking. */
  perValue?: {
    field: string;
    limit: number;
  };
  cursor?: string;
  include?: "documentText"[];
  /** The most passages each hit lists in `passages`, 1 to 20. Absent, a hit has only its `text`. */
  passages?: number;
  /**
   * The most characters of `context` each hit carries, up to 200,000: the text around the places
   * that matched. Absent or 0, a hit has only its `text`.
   */
  context?: number;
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
```

### FindResult

```ts
interface FindResult {
  /** Committed documents searchable by words alone. Absent when none. */
  pendingVectors?: number;
  nextCursor?: string;
  hits: IndexHit[];
  /** Set when a hosted reranker was asked, which it is only where it can change the page; with `error`, it failed and the hits keep the order they had without it. */
  reranked?: {
    by: string;
    error?: string;
  };
  /** Spaces that ranked nothing for part of the search; absent when none was left out. */
  spacesLeftOut?: SpaceLeftOut[];
  fresh: boolean;
  indexes: IndexFreshness[];
}
```

### GetRequest

```ts
interface GetRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  id: string;
  /** Also return the document's text, or part of it. */
  text?: TextRequest | true;
}
```

### GroveIndexErrorCode

```ts
/** A structured failure of GroveIndex. `code` is stable; `hint` names the fix. */
type GroveIndexErrorCode =
  | "deadline_exceeded"
  | "model_missing"
  | "model_unpinned"
  | "download_failed"
  | "hash_mismatch"
  | "hash_unresolvable"
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "store_settings_invalid"
  | "platform_unsupported"
  | "index_format_unsupported"
  | "store_locked"
  | "disk_full"
  | "store_corrupt"
  | "version_unsupported"
  | "embedder_changed"
  | "source_unclean"
  | "unauthorized"
  | "token_expired"
  | "forbidden"
  | "remote_failed"
  | "unavailable"
  | "credential_missing"
  | "dependency_missing"
  | "native_missing"
  | "rate_limited"
  | "quota_exceeded"
  | "unsupported_media"
  | "decode_failed"
  | "browser_missing"
  | "internal";
```

### HeldDocumentsRequest

```ts
/** Document ids to look for, any number of them: a client sends many in several requests. Only documents that pass `where` and `filter` are told of. */
interface HeldDocumentsRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  ids: string[];
}
```

### HeldDocumentsResult

```ts
/** Which of the requested ids the index knows, each list in request order. An id in neither is unknown to it. */
interface HeldDocumentsResult {
  /** Those in the index now. */
  ids: string[];
  /** Those that are not, and were sent: they wait to be indexed. */
  queued: string[];
}
```

### HeldViewsRequest

```ts
/** View content hashes of one kind. */
interface HeldViewsRequest extends ReadOptions {
  views: string[];
  /** Whose vectors are asked after: `image` when absent. */
  kind?: "image" | "audio" | "video";
}
```

### HeldViewsResult

```ts
/** The requested hashes whose vectors the index already holds in every space taking the kind, in request order. */
interface HeldViewsResult {
  views: string[];
}
```

### Index

```ts
/** An index from `openIndex` or `GroveIndexClient`. */
interface Index {
  /** Check a persistent root before serving even configuration-only requests. Wrappers forward this check. */
  format?(options?: ReadOptions): Promise<IndexFormat | undefined>;
  /** Open existing tables and load the models that embed a search's words. */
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
  /** Which of the given document ids are indexed, and which wait to be. Its cost follows the number of ids, not the size of the index. */
  heldDocuments(request: HeldDocumentsRequest): Promise<HeldDocumentsResult>;
  get(request: GetRequest): Promise<StoredDocument | null>;
  list(request?: ListRequest): Promise<ListResult>;
  hasMedia?(
    request: ReadOptions & {
      sha256: string;
      filter?: FilterTerm[];
    },
  ): Promise<boolean>;
  find(query: FindQuery): Promise<FindResult>;
  /** The vector an example ranks by in one space (the first when absent), or null when this index has none (no such document, or under a paid embedder no such media). With `embedQuery`, a hosted (paid) space embeds an image or audio example, sending it to that service; otherwise it answers only from stored vectors. */
  exampleVector(
    example: Example,
    space?: string,
    options?: ReadOptions & {
      embedQuery?: boolean;
      filter?: FilterTerm[];
    },
  ): Promise<number[] | null>;
  /** Every listed document ranked by its stored vector, most distant first, uncut; an unindexed id is skipped. */
  outliers(request: OutliersRequest): Promise<OutliersResult>;
  status(options?: StatusOptions): Promise<IndexStatus>;
  /** Indexes documents under their own ids, replacing any pushed under the same id; unchanged ones are not rewritten. */
  put(documents: PutDocument | PutDocument[], options?: PutOptions): Promise<PutResult>;
  /** Records a durable job for documents given inline, by URL or by hash. */
  submit(request: IngestRequest): Promise<IngestJobStatus>;
  /**
   * A job's state, or a `not_found` error for one this collection does not have. On a local index, a
   * job that still waits gets going with it.
   */
  job(id: string): Promise<IngestJobStatus>;
  controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus>;
  /**
   * What building the index for the server's next embedders would take, or how far that is. Asking
   * spends nothing. It covers every collection of the server's index.
   */
  reindex?(options?: ReadOptions): Promise<ReindexPlan>;
  /** Starts a change of embedders, switches with documents missing, goes back, or drops the old table. */
  controlReindex?(action: ReindexAction): Promise<ReindexStatus>;
  /** Sets declared fields on matching documents of any origin without converting or embedding. */
  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult>;
  /**
   * Removes matching pushed documents, or the whole collection. Refuses explicit ids of another
   * origin. Both mutations skip unknown ids. Searches stop finding the documents at once, and every
   * copy goes some minutes later: `status().removal` says when.
   */
  remove(selector: RemoveSelector): Promise<RemoveResult>;
}
```

### IndexDescription

```ts
/**
 * What an index is: its backend, collection, embedder (the first space, which takes images and
 * text), every space, the media it ranks, its transcriber if any, and declared fields.
 */
interface IndexDescription {
  embedWords?: boolean;
  /** Remove known secret formats from incoming text and query words. */
  removeSecrets?: boolean;
  /** Accept source removal counts in sync content. Older servers reject this field. */
  acceptsSecretCounts?: boolean;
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
  /** From a server that takes media in parts: the most bytes one part may have. */
  partLimit?: number;
}
```

### IndexFreshness

```ts
interface IndexFreshness {
  collection: string;
  backend: string;
  fresh: boolean;
  builtFrom: BuiltFrom | null;
  /** True when no build finished but the index holds documents a source (a folder, a feed, web pages) wrote. */
  fromSource?: boolean;
  /** The spaces searched, from a server whose key may not describe the collection. */
  spaces?: {
    id: string;
    revision: string;
  }[];
}
```

### IndexHit

```ts
interface IndexHit {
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
```

### IndexStatus

```ts
interface IndexStatus {
  /** Committed documents searchable by words alone. Absent when none. */
  pendingVectors?: number;
  shared?: {
    pid: number;
  };
  /** The persistent store's format and last writer, once initialized. */
  format?: IndexFormat;
  collection: string;
  backend: string;
  removeSecrets?: boolean;
  embedder: EmbedderIdentity;
  /** The endpoint that made the stored text vectors. */
  localEndpoint?: LocalEndpoint & {
    dimension: number;
  };
  recordedEmbedder: {
    id: string;
    revision: string;
    dimension: number;
  } | null;
  documents: number;
  /** Whether every copy of removed documents is gone from the store. */
  removal?: RemovalStatus;
  /**
   * The index's copy in a bucket, on the server that publishes it. `writer` is false once another
   * server has taken the copy over: this one then takes no saves. `lacking` counts the saves,
   * patches and removals made here that the copy does not hold yet, `publishing` says whether the
   * server is sending to the bucket now, and `error` says why the last publish failed, while it is
   * tried again.
   */
  copy?: {
    writer: boolean;
    lacking: number;
    publishing: boolean;
    error?: {
      code: string;
      message: string;
    };
    /** The last time the index went back to a snapshot, and what is not in it since. */
    restored?: Restored;
  };
  /** The index's snapshots, on the server that takes them. */
  backup?: BackupStatus;
  /**
   * Waiting documents that a later release queued in a format this one does not read, and those
   * formats. They stay waiting until a release that reads them runs on the index.
   */
  newerWork?: {
    documents: number;
    formats: number[];
  };
  /**
   * Set once a server has found a file of a table missing or unreadable: the table, and what to do.
   * A server whose saves wait for the copy repairs the index itself, and has this only until then
   * or when the copy is damaged too.
   */
  damaged?: {
    table: string;
    hint: string;
  };
  /**
   * Set when the disk of an index folder is almost full, with its free bytes. Make room: with
   * still fewer, saves fail with `disk_full`.
   */
  disk?: {
    freeBytes: number;
    low: boolean;
  };
  /** A change of embedders that is being built, or that `finish` has not ended yet. */
  reindex?: ReindexStatus;
  builtFrom: BuiltFrom | null;
  fresh: boolean;
  /**
   * Recordings whose words came from another speech model or language than this index hears with now. A sync reads
   * the source's again. `pushed` of them were pushed, so put those again: `pushedIds` holds the first 100.
   */
  heardOtherwise?: {
    documents: number;
    pushed: number;
    pushedIds: string[];
  };
  /** What a server knows of its own run, when what runs it says so. */
  server?: ServerRun;
  /** The audio decoders, when the index takes audio. */
  decoders?: DecoderStatus[];
  /** This machine's local baseline, as `gidx setup` installs it; added by the folder surfaces. */
  baseline?: BaselineReadiness;
  /** Last provider recorded for each local model in this folder surface's models directory. */
  providers?: Providers;
  /** Whether the optional CUDA files are installed in this models folder. */
  cuda?: boolean;
  /** Whether CUDA can run pictures and sounds on this machine. */
  cudaMedia?: boolean;
  /** Live MCP choice, or the last MCP observation in CLI status. */
  reranker?: {
    name: string;
    reason?: string;
  };
  /** Files and folders of this folder left out because their names start with a dot, when there are any. */
  hidden?: {
    files: number;
    folders: number;
  };
  /** The source's conversions, when it converts. */
  conversion?: ConversionStatus;
  /** The retention terms each hosted embedder and converter this index used worked under; absent when none is hosted. */
  retention?: {
    kind: "embedder" | "converter";
    id: string;
    retention: Retention;
  }[];
  /** The services that captured web pages with this machine's state directory; added by the folder surfaces, absent when there are none. */
  captureServices?: CaptureService[];
  /** One entry per hosted space, only when `checkDrift` was asked. */
  drift?: SpaceDrift[];
}
```

### IngestJobAction

```ts
type IngestJobAction = "pause" | "resume" | "cancel";
```

### IngestJobStatus

```ts
/** An ingest job: its documents counted by the state each one is in. */
interface IngestJobStatus {
  secretsRemoved?: number;
  job: string;
  collection: string;
  /** `failed` when the job ended with at least one failed document; the others are committed. */
  outcome: "running" | "paused" | "cancelled" | "committed" | "failed";
  total: number;
  /** Processed, and waiting for the writer to publish them. */
  embedded: number;
  /** Searchable by words while their vectors are still due. */
  wordsOnly?: number;
  /** Published: where a save waits for the index's copy in a bucket, those the copy has. `removed` of them were removals. */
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
    error: {
      code: GroveIndexErrorCode | (string & {});
      message: string;
      hint?: string;
    };
  }[];
  /** Why no document can be processed right now. The job goes on when this passes. */
  blocked?: {
    code: GroveIndexErrorCode | (string & {});
    message: string;
    hint?: string;
  };
}
```

### IngestRequest

```ts
interface IngestRequest extends PutOptions {
  documents: PutDocument | SourceReference | (PutDocument | SourceReference)[];
  /** Starts a new run of the same documents: the same runId and documents give the same job while its result stands; it is not an idempotency key. */
  runId?: string;
}
```

### ListRequest

```ts
interface ListRequest extends ReadOptions, Pick<FindQuery, "where" | "filter"> {
  offset?: number;
  limit?: number;
}
```

### ListResult

```ts
interface ListResult {
  documents: StoredDocument[];
  nextOffset?: number;
}
```

### MissingConverter

```ts
/** A converter that would improve results but cannot run here, and the command that installs what it needs. */
interface MissingConverter {
  converter: string;
  peer: string;
  version: string;
  install: string;
  reason?: string;
}
```

### OutliersRequest

```ts
interface OutliersRequest extends ReadOptions {
  filter?: FilterTerm[];
  ids: string[];
}
```

### OutliersResult

```ts
interface OutliersResult {
  members: number;
  ranking: {
    id: string;
    distance: number;
  }[];
}
```

### Passage

```ts
/** One place in a document that matched. */
interface Passage {
  view: string;
  media: ViewKind;
  /** Where in the document it lies. */
  anchor?: Anchor;
  /** Its text; absent for an image or sound. */
  text?: string;
  /** Orders the passages of one document; it does not compare across documents. */
  score: number;
}
```

### PatchResult

```ts
interface PatchResult {
  /** The indexed documents it changed. */
  patched: number;
  /** The documents of jobs, not indexed yet, that get the fields once they are. */
  queued: number;
}
```

### PendingResult

```ts
/** The work a sync would do, counted without embedding anything; totals are over spaces. `price` totals the hosted spaces, `"unknown"` if any is. */
interface PendingResult {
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
```

### Price

```ts
/** What a hosted space's pending work costs: a figure, or `"unknown"` where the price is unpublished or the work unmeasured; never 0 for lack of knowledge. */
type Price =
  | {
      usd: number;
    }
  | "unknown";
```

### PutDocument

```ts
/** A document an agent hands over: exactly one of `markdown`, `bytes` (with `mediaType`), `file` and `document`. */
interface PutDocument {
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
```

### PutOptions

```ts
interface PutOptions {
  /** The MCP client as read from the handshake, never from a document. */
  client?: {
    name: string;
    version: string;
  };
  /** The id of a paid or off-machine transcriber the caller allows to run on this put's audio. */
  transcriber?: string;
}
```

### PutResult

```ts
/** What a put answers: what it wrote, or the job that will write it. */
type PutResult = PutWritten | Queued;
```

### PutWritten

```ts
interface PutWritten {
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
```

### Queued

```ts
/** A write an ingest job does: the job to wait for. */
interface Queued {
  job: string;
}
```

### ReadOptions

```ts
interface ReadOptions {
  deadlineMs?: number;
  signal?: AbortSignal;
}
```

### ReindexAction

```ts
/** `start` and `back` build the other set's table and switch to it once it is whole, `switch` does with documents missing, `finish` drops the table that no longer counts. */
type ReindexAction = "start" | "switch" | "back" | "finish";
```

### ReindexPlan

```ts
/**
 * What a build would do. Asking spends nothing, and reads each document that the other table
 * lacks. While a job builds, only how it stands is told: `spaces` is empty and `price` `unknown`.
 */
interface ReindexPlan extends ReindexStatus {
  spaces: PendingResult["spaces"];
  price: Price;
  disk: {
    neededBytes: number;
    freeBytes: number;
  };
}
```

### ReindexStatus

```ts
interface ReindexStatus {
  /**
   * `none`: nothing was built. `building`: the job fills the new table. `paused`: by hand,
   * as a restored snapshot had it under way, or `blocked` says why. `missing`: everything is there but the documents `missing` counts.
   * `switched`: searches read the new table, and the one before is kept for `back`.
   */
  state: "none" | "building" | "paused" | "missing" | "switched";
  /** The embedders searches use now. */
  from: {
    id: string;
    revision: string;
  }[];
  /** The other set, as the server's settings name it. Absent when they name none. */
  to?: {
    id: string;
    revision: string;
  }[];
  /** The job that builds. */
  job?: string;
  /** The documents of the index, and those the new table has as they are now. */
  documents: number;
  done: number;
  /** Documents that a sync has to send again, of which `ids` names the first 100. */
  missing?: {
    documents: number;
    ids: string[];
  };
  blocked?: {
    code: string;
    message: string;
  };
}
```

### RemoveResult

```ts
interface RemoveResult {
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
```

### RemoveSelector

```ts
/** The documents to remove. `all` takes the whole collection, whoever added its documents. */
type RemoveSelector =
  | (DocumentSelector & {
      all?: never;
      ids?: never;
    })
  | {
      all: true;
      filter?: never;
      ids?: never;
    };
```

### ServerRun

```ts
interface ServerRun {
  /** The server image and the model folders it ships, regardless of active settings. */
  image?: "full" | "slim" | "text";
  localModels?: string[];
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
```

### Signal

```ts
/** One ranking that placed a hit; `space` names a vector ranking's space, `example` the example's position in `like`. */
interface Signal {
  signal: SignalName;
  space?: string;
  example?: number;
  rank: number;
  score: number;
}
```

### SignalName

```ts
/** The signal a ranking carries. */
type SignalName = (typeof signalOrder)[number];
```

### SourceReference

```ts
/**
 * A document a job fetches when it runs: from a public `https` URL, or by content hash from the
 * index's blob source. Everything but the body is as in `PutDocument`.
 */
type SourceReference = Omit<
  PutDocument,
  "markdown" | "bytes" | "file" | "document" | "assetBytes" | "screenshot" | "mediaType"
> & {
  mediaType: string;
} & (
    | {
        url: string;
      }
    | {
        sha256: string;
      }
  );
```

### SourceSyncQueued

```ts
/** `syncSource` with `wait: false` against an index that queues: the jobs still to finish. */
interface SourceSyncQueued {
  jobs: string[];
  /** How many documents could not be sent; `errors` lists them. */
  failed?: number;
  errors?: SyncWritten["errors"];
  /** Files, sidecars and individual fields omitted during sync. */
  leftOut?: ListingOmission[];
  unread?: UnreadDocument[];
}
```

### SourceSyncResult

```ts
type SourceSyncResult = SyncWritten | SourceSyncQueued;
```

### SpaceDescription

```ts
/** One vector space of an index: its embedder and what it takes in. */
type SpaceDescription = EmbedderIdentity & {
  inputs: EmbedderInput[];
  /** Present when a hosted space embeds a search's words with a local copy of its model. */
  localQueries?: true;
  /** A hosted space's route, model, key variable name (never the key) and published prices. */
  hosted?: HostedDescriptor & {
    prices: Pick<PriceRow, "input" | "unit" | "usd" | "source">[];
  };
};
```

### SpaceDrift

```ts
/** What `status` reports about one hosted space's canary. */
interface SpaceDrift {
  space: string;
  /** Cosine between the stored canary and a fresh embedding of it; null when no canary is stored. */
  cosine: number | null;
}
```

### SpaceLeftOut

```ts
/** A space that ranked nothing for part of a search, and why. */
interface SpaceLeftOut {
  space: string;
  input: "words" | "example";
  /** `query`: the query said `embedQuery: false`; `setting`: the index or server turned off embedding a search's words; `not_asked`: an example picture or recording is sent to a hosted space only with `embedQuery: true`, and the space holds no vector for it; `read_only`: the space sends under retention "provider-terms" and this read-only index cannot record that. */
  reason: "query" | "setting" | "not_asked" | "read_only";
}
```

### StaleConversion

```ts
/** A conversion made by an older revision of its converter. */
interface StaleConversion {
  id: string;
  converter: string;
  revision: string;
  current: string;
  reason: "converter_revised";
  message: string;
}
```

### StatusOptions

```ts
interface StatusOptions extends ReadOptions {
  /** Re-embed each hosted space's canary and report the cosine; sends the canary to each hosted service. */
  checkDrift?: boolean;
}
```

### StoredDocument

```ts
interface StoredDocument {
  id: string;
  uri: string;
  fields: Record<string, FieldValue | boolean>;
  metadata?: Record<string, unknown>;
  /** From `get`, when asked for and the document has text. */
  text?: StoredText;
}
```

### StoredText

```ts
interface StoredText {
  content: string;
  /** Where `content` starts in the whole text. */
  offset: number;
  /** The whole text's length in characters. */
  length: number;
  /** Where to go on, when there is more. */
  nextOffset?: number;
}
```

### SyncContent

```ts
/**
 * A document's content hash and views; `textVectors` are, by space, the vectors of the document's
 * text as the index composes it, from a caller that embeds.
 */
interface SyncContent {
  /** Replacements made by the source before it cut the document into views. */
  secretsRemoved?: number;
  sha256: string;
  views: SyncView[];
  textVectors?: Record<string, number[]>;
}
```

### SyncDocument

```ts
/** A listed document; `content` is present only once the backend asked for it. */
interface SyncDocument {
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
```

### SyncQueued

```ts
/** A sync whose write is a job. `needed` is present only while the sync still wants content; the last step is exactly `{ job }`. */
interface SyncQueued {
  job: string;
  needed?: string[];
  /** Parts that documents in `needed` name and the server does not hold: send them again. */
  missing?: string[];
  /** Documents that could not be sent or were refused. The index keeps what it has of them. */
  errors?: IngestJobStatus["errors"];
  /** Documents with a view that could not be read, which the job indexes without it. */
  unread?: UnreadDocument[];
}
```

### SyncRequest

```ts
interface SyncRequest {
  documents: SyncDocument[];
  head?: string;
  rebuild?: boolean;
  /** The origin of the listed documents; "source" when absent. "push" is refused. */
  origin?: string;
  /** The embedder of each space whose vectors the request carries. */
  vectorsBy?: {
    id: string;
    revision: string;
  }[];
  /** The id of a paid or off-machine transcriber the caller allows to run in this request. */
  transcriber?: string;
}
```

### SyncResult

```ts
type SyncResult = (SyncWritten | SyncQueued) & {};
```

### SyncSourceOptions

```ts
interface SyncSourceOptions {
  rebuild?: boolean;
  batch?: number;
  transcriber?: string;
  wait?: boolean;
}
```

### SyncView

```ts
/**
 * One view of a document. `image` and `audio` are base64 and are sent only to sync, never to
 * pending. A caller that embedded a view sends its `vectors` by space instead of the bytes. A view
 * may be sent as its `sha256` and `mediaType` alone, for a server with a blob source to read.
 */
interface SyncView {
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
```

### SyncWritten

```ts
/** What a sync wrote. `needed` lists the ids whose content the backend still wants. */
interface SyncWritten {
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
```

### TextRequest

```ts
/** Which part of a document's text to return. */
interface TextRequest {
  /** Center the text on the passage at this view, such as a hit's `view`. */
  view?: string;
  /** Start here instead, in characters; a result's `nextOffset` continues it. */
  offset?: number;
  /** The most characters, 1 to 200,000; 20,000 when absent. */
  limit?: number;
}
```

## Documents and sources

### DEFAULT_BODY_LIMIT

```ts
const DEFAULT_BODY_LIMIT: number;
```

### FEED_FIELDS

```ts
const FEED_FIELDS: Fields;
```

### FOLDER_FIELDS

```ts
const FOLDER_FIELDS: Fields;
```

### FORMAT_FIELDS

```ts
const FORMAT_FIELDS: Fields;
```

### PUT_FORMATS

```ts
const PUT_FORMATS: readonly PutFormat[];
```

### feedSource

```ts
function feedSource(o: FeedSourceOptions): Source;
```

### fetchPublicImage

```ts
/** Downloads an image from a public `https` address and returns it base64. Redirects are not followed. */
function fetchPublicImage(url: string, options?: FetchPublicImageOptions): Promise<string>;
```

### folderSource

```ts
function folderSource(
  dir: string,
  options?: {
    /** Continue on malformed JSON and report omitted files, fields and sidecars. */
    onLeftOut?: (entry: ListingOmission) => void;
    /** Additional declared columns when the index also serves other sources. */
    sidecarFields?: Fields;
    ffmpeg?: string;
    env?: NodeJS.ProcessEnv;
    sceneThreshold?: number;
    frameEveryS?: number;
    /** Where setup put FFmpeg. Default: the models folder of `env`. */
    modelsDir?: string;
  } & ConversionOptions,
): Source;
```

### fromFormat

```ts
function fromFormat(
  format: PutFormat,
  result: unknown,
  options?: FromFormatOptions,
): Promise<PutDocument[]>;
```

### readPutFile

```ts
/** Read a client-side file before sending it as bytes. */
function readPutFile(doc: PutDocument, limit?: number): Promise<PutDocument>;
```

### redactSecrets

```ts
/** Replace known secret formats locally, counting each occurrence. */
function redactSecrets(
  text: string,
  {
    key,
  }?: {
    key?: Uint8Array;
  },
): {
  text: string;
  removed: number;
};
```

### sha256Hex

```ts
const sha256Hex: (data: Uint8Array | string) => string;
```

### Anchor

```ts
/** Where in its document a view lies; inside an email's attachment, also the names of the attachments. */
type Anchor =
  | ({
      startS: number;
      endS: number;
    } & {
      attachment?: string[];
    })
  | ({
      page: number;
      bbox?: [number, number, number, number];
    } & {
      attachment?: string[];
    })
  | ({
      section: string[];
    } & {
      attachment?: string[];
    })
  | ({
      sheet: string;
      range: string;
    } & {
      attachment?: string[];
    })
  | ({
      slide: number;
    } & {
      attachment?: string[];
    })
  | ({
      fragment: string;
    } & {
      attachment?: string[];
    });
```

### ConversionOptions

```ts
interface ConversionOptions {
  removeSecrets?: boolean;
  /** GroveIndex's state directory; conversions and their ledger live under `<stateDir>/conversions`. In memory when absent. */
  stateDir?: string;
  /** Converters beyond GroveConvert's built-ins, such as a hosted one; one that leaves the machine runs only when named. */
  converters?: Converter[];
  /** Ids of converters to convert with, ahead of GroveConvert's own choice, for the media types they accept. */
  convertWith?: string[];
  /** Called once per file actually converted (not on a cache hit). */
  onConvert?: (path: string, converter: string) => void;
  /** "zero" (the default) refuses a hosted converter that sends documents under its service's own retention terms; "provider-terms" accepts them. */
  retention?: Retention;
}
```

### FeedSourceOptions

```ts
interface FeedSourceOptions {
  /** Feed URLs. */
  feeds?: string[];
  /** The path of a local OPML file whose outlines' `xmlUrl` are feed URLs too. */
  opml?: string;
  /** Where fetched bodies are kept, content-addressed: `<state>/feeds`. */
  cacheDir: string;
  /** Fetch only public https URLs. */
  publicOnly?: boolean;
  ffmpeg?: string;
  /** Where `gidx setup` installed FFmpeg; the default models folder when absent. */
  modelsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** As the folder source's: FFmpeg's scene-change threshold for a video enclosure's frames. */
  sceneThreshold?: number;
  /** As the folder source's: the longest gap, in seconds, between a video enclosure's frames. */
  frameEveryS?: number;
}
```

### FetchPublicImageOptions

```ts
interface FetchPublicImageOptions {
  /** Resolves a host in place of the system resolver. */
  lookup?: (
    hostname: string,
    options: {
      all: true;
    },
  ) => Promise<LookupAddress[]>;
  limit?: number;
  timeoutMs?: number;
}
```

### FromFormatOptions

```ts
interface FromFormatOptions {
  /** Fetches a screenshot URL and returns it base64; defaults to `fetchPublicImage`. */
  fetchScreenshot?: (url: string) => Promise<string>;
  limit?: number;
}
```

### ListingOmission

```ts
type ListingOmission = SourceOmission | SidecarOmission;
```

### LoadedDocument

```ts
/** A document loaded on demand: the media's bytes and each view to embed. */
interface LoadedDocument {
  /** Empty when the caller took `sha256` and does not hold the file, as for a recording. */
  bytes: Uint8Array;
  /** The content hash when the caller already took it; otherwise taken of `bytes`. */
  sha256?: string;
  views: LoadedView[];
  /** Set when the content could not be read, so `views` lacks it. */
  problem?: ReadProblem;
}
```

### LoadedView

```ts
/** One view of a loaded document: an image, an audio clip or a text, with where it lies. */
interface LoadedView {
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
```

### Measure

```ts
/** What a passage model counts, said so that another process can count the same: characters (UTF-16 units), UTF-8 bytes, or tokens of the tokenizer in a folder holding `tokenizer.json` and `tokenizer_config.json`. */
type Measure =
  | "characters"
  | "bytes"
  | {
      tokenizer: string;
    };
```

### MediaKind

```ts
/** The kind of media a document is or holds. */
type MediaKind = "image" | "audio" | "video" | "text";
```

### PassageModel

```ts
interface PassageModel {
  window: number;
  /** Includes the tokenizer's special tokens. */
  count: (input: string) => number;
  prefix?: string;
  /** Absent, the model can only be used in its own process. */
  measure?: Measure;
}
```

### PendingViews

```ts
/** Views available before conversion, including those of copies sharing a conversion. */
type PendingViews = (id: string, sha256: string, views: LoadedView[]) => Promise<void>;
```

### PutFormat

```ts
/**
 * Maps two agent-side result formats to documents for `put`: `"firecrawl"` (a scrape result, a
 * crawl's `data[]`, or an MCP tool result carrying either) and `"workiq"` (an MCP `retrieve` or
 * `fetch_blob` result, read from `structuredContent`).
 */
type PutFormat = "firecrawl" | "workiq";
```

### ReadProblem

```ts
/** Why a document's content, or part of it, could not be read. */
interface ReadProblem {
  code: string;
  message: string;
  /** Set when the file changed or could not be opened: the next sync reads it again, whatever its version. */
  again?: true;
}
```

### SidecarOmission

```ts
interface SidecarOmission {
  id: string;
  field?: string;
  reason: "invalid_json" | "invalid_value" | "invalid_field" | "reserved_field";
}
```

### Source

```ts
interface Source {
  /** Bind removal before listing, caching converted text or cutting passages. Leave the original source usable by other indexes. */
  withSecretRemoval?(
    secrets: Pick<import("./remove-secrets.ts").SecretRemoval, "canonical" | "text">,
  ): Source;
  /** The origin its documents carry; `"source"` when absent. `"push"` is reserved. */
  origin?: string;
  list(
    onOmit?: (item: SourceOmission) => void,
    onSidecarOmit?: (item: SidecarOmission) => void,
  ): Promise<SourceDocument[]>;
  load(doc: SourceDocument, model?: PassageModel): Promise<LoadedDocument>;
  /** For a source whose `list` captures pages with a service: what it lists without asking the service, and what is left to capture. */
  forecastCaptures?(): Promise<{
    docs: SourceDocument[];
    capture: CaptureForecast;
  }>;
  /** The commit the source is on, recorded as `builtFrom.head`. */
  head?(): Promise<string>;
  /** Whether the source changed since `commit`. */
  changedSince?(commit: string): Promise<boolean>;
  /** Whether the source has no uncommitted changes. */
  clean?(): Promise<boolean>;
  /** The audio decoders the source's `load` uses, as `status()` reports them. */
  decoders?(): DecoderStatus[];
  /** Forecasts the conversions loading these documents would run, converting nothing. */
  forecastConversions?(
    docs: SourceDocument[],
    pendingViews?: PendingViews,
  ): Promise<ConversionForecast>;
  /** The files and folders it passes over because their names start with a dot. */
  hidden?(): Promise<{
    files: number;
    folders: number;
  }>;
  /** What its conversions report: converters missing here, per-file warnings and stale conversions. */
  conversionStatus?(): Promise<ConversionStatus>;
  /** Called when a sync has ended, to drop what the source keeps for documents that are gone. */
  forget?(o: { rebuild: boolean }): Promise<void>;
}
```

### SourceDocument

```ts
/** One indexable document, as listed: cheap to produce, no media bytes read. */
interface SourceDocument {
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
```

### SourceOmission

```ts
interface SourceOmission {
  path: string;
  reason: "lfs_pointer";
}
```

### UnreadDocument

```ts
/** A document whose content, or part of it, could not be read. Its name, its fields and what was read are indexed. */
interface UnreadDocument extends ReadProblem {
  id: string;
}
```

### ViewKind

```ts
/** The kind of one view of a document. */
type ViewKind = "image" | "audio" | "video" | "transcript" | "generated" | "text";
```

## Folders and the state folder

### defaultStateDir

```ts
/** GroveIndex's state directory: GROVEINDEX_STATE, else the user cache folder's `groveindex`. */
function defaultStateDir(env?: NodeJS.ProcessEnv): string;
```

### folderStatus

```ts
/**
 * The index's status, with the audio decoders of the folder source `indexFolder` decodes with:
 * here, on this machine, also when the index is on a server.
 */
function folderStatus(
  index: Index,
  folder: string,
  {
    checkDrift,
    ...o
  }?: FolderOptions & {
    checkDrift?: boolean;
  } & ReadOptions,
): Promise<IndexStatus>;
```

### indexFolder

```ts
/** Indexes the folder; documents convert with the converters the call and the collection's settings name. */
function indexFolder(
  index: Index,
  folder: string,
  o?: SyncChoices & {
    wait?: true | undefined;
  } & FolderOptions,
): Promise<SyncWritten>;
function indexFolder(
  index: Index,
  folder: string,
  o?: SyncChoices & FolderOptions,
): Promise<SourceSyncResult>;
```

### pendingFolder

```ts
/**
 * The work `indexFolder` would do, conversions included (files, pages, and hosted conversions with
 * their price or "unknown"); it converts and embeds nothing.
 */
function pendingFolder(
  index: Index,
  folder: string,
  {
    rebuild,
    ...o
  }?: {
    rebuild?: boolean;
  } & FolderOptions &
    ReadOptions,
): Promise<PendingResult>;
```

### FolderOptions

```ts
type FolderOptions = Pick<
  SurfaceOptions,
  "ffmpeg" | "sceneThreshold" | "frameEveryS" | "state" | "models" | "speech"
> & {
  /** Converters besides the built-in ones, such as a hosted one; each runs only when named by `convertWith`. */
  converters?: Converter[];
  /** The ids of the converters this call names. */
  convertWith?: string[];
  /** "provider-terms" lets a hosted converter send documents under its service's own retention terms; "zero" (the default) refuses one. */
  retention?: Retention;
};
```

### SurfaceOptions

```ts
interface SurfaceOptions {
  folder: string;
  /** False: a search's words go to a hosted embedder only when the request asks. */
  embedWords?: boolean;
  /** Remove known secret formats from incoming text and query words. */
  removeSecrets?: boolean;
  /** The local index's folder; `<folder>/.gidx` when absent. */
  index?: string;
  /** The collection's name; "default" when absent, whatever the paths. */
  collection?: string;
  /** A GroveIndex server's URL; the index is local when absent. */
  server?: string;
  /** The environment variable holding the server's API key. */
  serverKeyEnv?: string;
  models?: string;
  /** GroveIndex's state directory: the feed cache, web captures and the browser choice; see `defaultStateDir`. */
  state?: string;
  /** A named local embedder, or a ready one such as a hosted embedder. */
  embedder?: "siglip2" | "scripted" | Embedder;
  /** Use this embedding server in place of the bundled text encoder. */
  textEndpoint?: LocalTextOptions;
  /** Further spaces, after the audio ones. */
  spaces?: Embedder[];
  /** The FFmpeg binary for audio other than WAV. */
  ffmpeg?: string;
  /** The scene-change threshold for video frames (0 to 1). */
  sceneThreshold?: number;
  /** The longest gap, in seconds, between video frames. */
  frameEveryS?: number;
  /** The speech model, by id; the recorded choice when absent. */
  speech?: string;
  /** The collection's speech language; detected per document when absent. */
  language?: string;
  /** "bundled" reranks with the local model, and is refused with a server, or a hosted embedder or space; "none" when absent. */
  reranker?: "bundled" | "none" | "gte-reranker-modernbert-base";
  /** What reranks in place of the bundled model. */
  rerankWith?: Reranker;
  /** The collection's settings: ids of the converters that convert its documents, in addition to those a call names. */
  convertWith?: string[];
}
```

### SyncChoices

```ts
type SyncChoices = {
  rebuild?: boolean | undefined;
  wait?: boolean | undefined;
};
```

## Embedders and transcribers

### ScriptedAudioEmbedder

```ts
/**
 * A deterministic audio embedder for offline tests: text is embedded as in `ScriptedEmbedder`, and
 * a clip through the UTF-8 text of its bytes, so a clip and a text can be made to match.
 */
class ScriptedAudioEmbedder implements Embedder {
  readonly id = "scripted-audio";
  readonly revision = "1";
  readonly inputs: readonly ["audio", "text"];
  readonly dimension: number;
  readonly paid?: boolean;
  constructor(
    dimension?: number,
    options?: {
      paid?: boolean;
    },
  );
  embedTexts(texts: string[]): Promise<Float32Array[]>;
  embedAudio(clips: Uint8Array[]): Promise<Float32Array[]>;
}
```

### ScriptedEmbedder

```ts
/**
 * A deterministic embedder for offline tests. Text becomes a bag of hashed words, so texts that
 * share words are close. An image is embedded through its caption: the UTF-8 text of its bytes
 * (tests pass the caption as the "image"), so an image and a text can be made to match.
 */
class ScriptedEmbedder implements Embedder {
  readonly id = "scripted";
  readonly revision = "1";
  /** Words and a picture of the same words score near 1, unrelated ones near 0. */
  readonly match: {
    logitScale: number;
    logitBias: number;
    odds: number;
  };
  readonly inputs: readonly EmbedderInput[];
  readonly dimension: number;
  readonly paid?: boolean;
  constructor(
    dimension?: number,
    options?: {
      paid?: boolean;
      inputs?: readonly EmbedderInput[];
    },
  );
  embedImages(images: Uint8Array[]): Promise<Float32Array[]>;
  embedVideo(clips: Uint8Array[]): Promise<Float32Array[]>;
  embedTexts(texts: string[]): Promise<Float32Array[]>;
}
```

### ScriptedTranscriber

```ts
/**
 * A deterministic transcriber for offline tests: each non-empty line of what the audio says is one
 * segment, from the start of the piece it is first heard in, `segmentS` seconds after the line before it there.
 */
class ScriptedTranscriber implements Transcriber {
  readonly id = "scripted-transcriber";
  readonly revision = "2";
  readonly paid = false;
  readonly leavesMachine = false;
  constructor(options?: {
    segmentS?: number;
  });
  /** The `xx` of a `[lang:xx]` marker in what the audio says; the marker stays in the segment text. */
  detectLanguage(audio: AudioInput): Promise<string | undefined>;
  transcribe(audio: AudioInput): Promise<Transcript>;
}
```

### cosine

```ts
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number;
```

### localTextEmbedder

```ts
/** A passage space backed by the user's OpenAI-compatible embeddings server. */
function localTextEmbedder({
  baseUrl,
  model,
  keyEnv,
  dimension,
  allowPublic,
}: LocalTextOptions): Promise<
  Embedder & {
    localEndpoint: {
      host: string;
      model: string;
      local: boolean;
    };
  }
>;
```

### normalize

```ts
/** Normalise to unit length in place-safe fashion (zero vectors stay zero). */
function normalize(v: Float32Array): Float32Array;
```

### AudioInput

```ts
/** Whole audio, or pieces in order, at any sample rate: the transcriber resamples. Pieces that touch are joined; a gap stays a gap. */
type AudioInput = AudioSamples | AsyncIterable<AudioSamples> | Iterable<AudioSamples>;
```

### AudioSamples

```ts
/** Mono samples from -1 to 1. */
interface AudioSamples {
  samples: Float32Array;
  sampleRate: number;
  /** Where the first sample sits in the recording. Default 0. */
  startS?: number;
}
```

### Embedder

```ts
/** An embedder turns images, text, audio and video into vectors of one space. */
interface Embedder {
  /** Load a deferred model without embedding a query. */
  warm?(): Promise<void>;
  /** Load the part of a deferred model that embeds pictures or sound, where `warm` loads only the part for words. */
  warmMedia?(): Promise<void>;
  /** Whether the model has loaded. Supplied instances default to ready. */
  ready?(): boolean;
  /** Stable name, e.g. `siglip2-base`. */
  readonly id: string;
  /** The pinned revision of the weights (a commit), or a version for scripted embedders. */
  readonly revision: string;
  readonly dimension: number;
  /** For a picture model: how its cosine similarity becomes the probability that words match a picture. Without it, pictures have no share of a words search beside text. */
  readonly match?: MatchScale;
  /** True when each embedding call costs money (a hosted embedder); near matches then embed nothing about the request. */
  readonly paid?: boolean;
  /** True when a hosted space embeds a search's words with a local copy of its model: they go nowhere and cost nothing. */
  readonly localQueries?: boolean;
  readonly localEndpoint?: LocalEndpoint;
  /** What the embedder takes; when absent, the inputs whose methods it has. */
  readonly inputs?: readonly EmbedderInput[];
  /** Each image is encoded file bytes (any format the decoder reads). Returns unit vectors. */
  embedImages?(images: Uint8Array[]): Promise<Float32Array[]>;
  /** The budget and formatting of passage inputs. */
  readonly passageModel?: PassageModel;
  /** When queries use a different prompt from indexed text. */
  embedQueries?(texts: string[]): Promise<Float32Array[]>;
  /** Returns unit vectors. */
  embedTexts(texts: string[]): Promise<Float32Array[]>;
  /** Each clip is encoded audio bytes. Returns unit vectors. */
  embedAudio?(clips: Uint8Array[]): Promise<Float32Array[]>;
  /** Each clip is encoded video bytes. Returns unit vectors. */
  embedVideo?(clips: Uint8Array[]): Promise<Float32Array[]>;
  /** Inputs embedded as asynchronous jobs, when the embedder has any; a sync records each job before it waits. */
  readonly jobs?: JobEmbedding;
}
```

### EmbedderInput

```ts
/** What an embedder takes in. */
type EmbedderInput = "image" | "text" | "audio" | "video";
```

### JobEmbedding

```ts
/** Media embedded as jobs the vendor runs asynchronously: submit, then poll until ready or failed. */
interface JobEmbedding {
  /** The inputs sent as jobs; the embedder's other inputs use its embed methods. */
  readonly inputs: readonly EmbedderInput[];
  /** Milliseconds between polls of a running job. */
  readonly pollIntervalMs: number;
  /** How long one sync waits for its jobs; past it the sync fails `remote_failed` and the next sync resumes them. */
  readonly timeoutMs: number;
  /** Submits one input; returns the vendor's job id. */
  submit(kind: EmbedderInput, media: Uint8Array): Promise<string>;
  /** Reads a job's state once. */
  poll(job: string): Promise<JobEmbeddingStatus>;
}
```

### JobEmbeddingStatus

```ts
/** An embedding job's state as read once. */
type JobEmbeddingStatus =
  | {
      status: "processing";
    }
  | {
      status: "ready";
      segments: JobSegment[];
    }
  | {
      status: "failed";
      reason: string;
    };
```

### JobSegment

```ts
/** One embedding a job returned: its span of the clip in seconds (absent for a whole input such as an image) and its unit vector. */
interface JobSegment {
  startS?: number;
  endS?: number;
  vector: Float32Array;
}
```

### LocalEndpoint

```ts
/** Public identity of an OpenAI-compatible text endpoint, without its URL path or key. */
interface LocalEndpoint {
  host: string;
  model: string;
  local: boolean;
}
```

### LocalTextOptions

```ts
interface LocalTextOptions {
  /** OpenAI-compatible base, including any path such as /v1. */
  baseUrl: string;
  model: string;
  /** Name of the environment variable containing the bearer token. */
  keyEnv?: string;
  /** When omitted, measure the dimension with one fixed input. */
  dimension?: number;
  /** Allow sending text to an address outside localhost and private IP ranges. */
  allowPublic?: boolean;
}
```

### TranscribeOptions

```ts
interface TranscribeOptions {
  /** Skips detection. */
  language?: string;
  /** Checked at least between the pieces a model processes. */
  signal?: AbortSignal;
  /** For a service: time allowed for its reply in milliseconds. Default 600000 (10 minutes). */
  timeoutMs?: number;
  /** Called as work advances, with the seconds of audio done so far. */
  onProgress?: (progress: { audioS: number }) => void;
}
```

### Transcriber

```ts
interface Transcriber {
  readonly id: string;
  /** Changes whenever the output may change: the model's files, or how audio is cut and joined. */
  readonly revision: string;
  readonly paid: boolean;
  readonly leavesMachine: boolean;
  readonly retention?: Retention;
  /** Lets `estimate` say what a recording costs. */
  readonly price?: HourlyPrice;
  /** Without `language`, detects it once from the lead when the model can. */
  transcribe(audio: AudioInput, options?: TranscribeOptions): Promise<Transcript>;
  detectLanguage?(
    audio: AudioInput,
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<string | undefined>;
  /** For a service that takes the original file, which is smaller than decoded audio. */
  transcribeFile?(source: MediaSource, options?: TranscribeOptions): Promise<Transcript>;
}
```

### Transcript

```ts
interface Transcript {
  segments: TranscriptSegment[];
  /** The language given or detected, such as "en". */
  language?: string;
  /** Seconds of audio transcribed. */
  audioS: number;
  warnings: TranscriptWarning[];
}
```

### TranscriptSegment

```ts
/** Plain text, never Markdown. Times are on the recording's timeline. */
interface TranscriptSegment {
  startS: number;
  endS: number;
  text: string;
  speaker?: string;
}
```

## Local models

### chooseSpeech

```ts
function chooseSpeech(modelsDir: string, id: string): Promise<void>;
```

### chosenSpeech

```ts
/**
 * The recorded choice; the default when none is recorded. A record that cannot be read or names no
 * speech model is an `invalid_input` error naming the file, never a silent default.
 */
function chosenSpeech(modelsDir: string): Promise<SpeechModelId>;
```

### installCuda

```ts
/** Install the pinned Linux x64 CUDA provider and NVIDIA dependencies under a models folder. */
function installCuda({
  modelsDir,
  media,
  onProgress,
}: {
  modelsDir: string;
  /** Set false for text models alone. */
  media?: boolean;
  onProgress?: (message: string) => void;
}): Promise<{
  dir: string;
}>;
```

### installSpeechModel

```ts
/** Downloads what is missing. The only call here that opens a connection. */
function installSpeechModel(
  options: ModelLocation & {
    /** Called as each file arrives, with its bytes so far and its size. */
    onProgress?: (p: InstallProgress) => void;
    signal?: AbortSignal;
  },
): Promise<void>;
```

### loadClap

```ts
/** CLAP: audio part fp32 by default or q8 with `audioDtype`, text part int8, remote models off. */
function loadClap(
  modelsDir: string,
  manifest?: ModelManifest,
  options?: {
    platform?: {
      platform: string;
      arch: string;
    };
    audioDtype?: "fp32" | "q8";
  },
): Promise<Embedder>;
```

### loadReranker

```ts
function loadReranker(
  modelsDir: string,
  manifest?: ModelManifest,
  {
    maxTextTokens,
    cudaOnly,
  }?: {
    maxTextTokens?: number;
    cudaOnly?: boolean;
  },
): Promise<LoadedReranker>;
```

### loadSiglip2

```ts
/** SigLIP2 base patch16-224: image part fp32, text part int8, remote models off. */
function loadSiglip2(
  modelsDir: string,
  manifest?: ModelManifest,
  options?: {
    platform?: {
      platform: string;
      arch: string;
    };
  },
): Promise<Embedder>;
```

### loadSpeech

```ts
function loadSpeech(id: string, modelsDir: string): Promise<Transcriber>;
```

### loadTextModel

```ts
function loadTextModel(
  modelsDir: string,
  manifest?: ModelManifest,
  /** With `later`, answers once the tokenizer is read: `warm` or the first text loads the weights. */
  {
    later,
  }?: {
    later?: boolean;
  },
): Promise<
  Embedder & {
    passageModel: PassageModel;
    embedQueries(texts: string[]): Promise<Float32Array[]>;
  }
>;
```

### probeCuda

```ts
/** Checks CUDA and cuDNN without importing Transformers or opening a model. */
function probeCuda(modelsDir: string): Promise<CudaStatus>;
```

### speechModelIds

```ts
const speechModelIds: SpeechModelId[];
```

### withDevice

```ts
function withDevice<T>(device: Device, fn: () => T): T;
```

### CudaBaseStatus

```ts
type CudaBaseStatus =
  | {
      available: true;
      source: "system" | "models";
    }
  | {
      available: false;
      reason: string;
    };
```

### CudaStatus

```ts
type CudaStatus = CudaBaseStatus & {
  media: boolean;
};
```

### Device

```ts
type Device = "auto" | "cpu";
```

### LoadedReranker

```ts
interface LoadedReranker extends Reranker {
  readonly provider: Provider;
  /** Wait for active scores and release the inference session. The next score loads it again. */
  dispose(): Promise<void>;
}
```

### Provider

```ts
type Provider = "cuda" | "coreml" | "dml" | "cpu";
```

### Providers

```ts
/** The provider each model last ran on; null when it has not run. */
type Providers = Record<
  "siglip2" | "clap" | "text" | "reranker" | "cohere" | "whisper" | "parakeet" | "silero",
  Provider | `${Exclude<Provider, "cpu">} (requested, unverified)` | null
>;
```

## Model setup

### CLAP_MANIFEST

```ts
const CLAP_MANIFEST: ModelManifest;
```

### GTE_RERANKER_MANIFEST

```ts
const GTE_RERANKER_MANIFEST: ModelManifest;
```

### MODEL_MANIFEST

```ts
const MODEL_MANIFEST: ModelManifest;
```

### RERANKER_MANIFEST

```ts
const RERANKER_MANIFEST: ModelManifest;
```

### TEXT_MANIFEST

```ts
const TEXT_MANIFEST: ModelManifest;
```

### modelFolder

```ts
function modelFolder(modelsDir: string, manifest?: ModelManifest): string;
```

### modelIsInstalled

```ts
/** True when every manifest file is present with its pinned hash. */
function modelIsInstalled(modelsDir: string, manifest?: ModelManifest): Promise<boolean>;
```

### pinnedDownload

```ts
/** GroveIndex's default downloader: verifies the pinned hash, falls back across `urls`, skips a present file. */
function pinnedDownload(
  modelsDir: string,
  options?: {
    fetch?: typeof fetch;
  },
): Download;
```

### setupBaseline

```ts
function setupBaseline(options: SetupBaselineOptions): Promise<BaselineReadiness>;
```

### setupModel

```ts
/**
 * Every model file in `<modelsDir>/<id>`, each missing one fetched through `options.download`, pinned to the manifest's revision and sha256: the Hugging Face host first,
 * then the fixed mirror.
 */
function setupModel(options: SetupOptions): Promise<{
  dir: string;
}>;
```

### BaselinePins

```ts
interface BaselinePins {
  models: {
    siglip2: ModelManifest;
    text: ModelManifest;
    reranker: ModelManifest;
    clap: ModelManifest;
    speech?: ModelManifest[];
  };
  ffmpeg: {
    release: string;
    builds: Record<
      string,
      FfmpegBuild & {
        fallback?: FfmpegBuild;
      }
    >;
  };
  browser: {
    version: string;
    builds: Record<string, BrowserBuild>;
  };
}
```

### BaselineReadinessOptions

```ts
interface BaselineReadinessOptions {
  /** Set false to omit optional NVIDIA support. */
  cuda?: boolean;
  ffmpeg?: string;
  platform?: Platform;
  /** The speech model to report instead of the recorded choice. */
  speech?: string;
  pins?: Partial<BaselinePins>;
}
```

### BrowserBuild

```ts
interface BrowserBuild {
  /** Relative to `<modelsDir>/browsers`. */
  executable: string;
  /** sha256 and size of the executable, from the downloaded build; empty while not pinned. */
  sha256: string;
  bytes: number;
  /** Size of the whole unpacked build on disk, reported as the piece's size. */
  diskBytes?: number;
}
```

### Download

```ts
/** Fetches one pinned file and returns where it landed. */
type Download = (file: PinnedDownload) => Promise<string>;
```

### FfmpegBuild

```ts
interface FfmpegBuild {
  /** Where the `.zip` or `.tar.xz` archive is, its sha256, and the binary's path in it. */
  url: string;
  archiveSha256: string;
  entry: string;
  /** sha256 and size of the unpacked binary. */
  sha256: string;
  bytes: number;
}
```

### ModelFile

```ts
interface ModelFile {
  path: string;
  /** Lower-case hex sha256; pinned. */
  sha256: string;
  /** Size in bytes; pinned with the hash. */
  bytes: number;
  /** Where it is fetched from, in order; absent for the manifest's own repository and mirror. */
  urls?: readonly string[];
}
```

### ModelManifest

```ts
interface ModelManifest {
  /** The name of its folder in the models folder. */
  id: string;
  /** The Hugging Face repository; absent when each file names its own `urls`. */
  repo?: string;
  /** The Hugging Face commit the weights are pinned to; empty while not pinned. */
  revision: string;
  /** Vector size; absent for a model that makes text, not vectors. */
  dimension?: number;
  primaryBase?: string;
  /** The release that mirrors the files; absent when one is over the 2 GiB a release file may have. */
  mirrorBase?: string;
  files: ModelFile[];
  /** A picture model's match scale, as published with its weights, and the factor on its odds. */
  match?: MatchScale;
  /** Transformers.js dtype per ONNX part, such as `{ encoder_model: "fp32" }`; absent for the loader's default. */
  dtype?: Record<string, string>;
}
```

### PinnedDownload

```ts
/** One file setup downloads, pinned to a version and a sha256 or sha512. */
interface PinnedDownload {
  /** Where the file is fetched from, tried in order when a host fails; a hash mismatch stops. */
  urls: string[];
  /** The version the hash pins (a release, a commit); never empty. */
  version: string;
  /** The file's sha256, 64 lower-case hex. Exactly one of `sha256` and `sha512` is given. */
  sha256?: string;
  /** The file's sha512, 128 lower-case hex. Exactly one of `sha256` and `sha512` is given. */
  sha512?: string;
  /** Where it lands, `/`-separated, relative to the models folder. */
  path: string;
}
```

### Platform

```ts
type Platform = {
  platform: string;
  arch: string;
};
```

### SetupBaselineOptions

```ts
interface SetupBaselineOptions extends BaselineReadinessOptions {
  modelsDir: string;
  /** False installs FFmpeg and the browser alone. */
  localModels?: boolean;
  onProgress?: (message: string) => void;
  download?: Download;
  installBrowser?: (args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
}
```

### SetupOptions

```ts
interface SetupOptions {
  /** `<stateDir>/models`. */
  modelsDir: string;
  /** Tests point these at loopback servers; the defaults are the manifest's fixed hosts. */
  manifest?: ModelManifest;
  onProgress?: (message: string) => void;
  /** Fetches one pinned file; defaults to GroveIndex's own `pinnedDownload(modelsDir)`. */
  download?: Download;
  /** Defaults to the running process; tests pass another. */
  platform?: {
    platform: string;
    arch: string;
  };
}
```

## Hosted embedders

### HOSTED_RERANKERS

```ts
/** The hosted rerankers with known settings, by `<route>/<vendor>/<model>`. Any other reranking model can be named too. */
const HOSTED_RERANKERS: {
    readonly "gateway/typesafe-ai/jev-1.16.0": {
        readonly kind: "decision";
        readonly zeroRetention: true;
    };
    readonly "gateway/voyage/rerank-3": {
        readonly kind: "reranking";
        readonly zeroRetention: false;
    };
    readonly "openrouter/typesafe/jev-1.16": {
        readonly kind: "decision";
        readonly zeroRetention: true;
        readonly provider: "typesafe";
    };
    readonly "openrouter/mongodb/rerank-3": {
        readonly kind: "reranking";
        readonly zeroRetention: false;
        readonly provider: "voyageai";
    };
    readonly "openrouter/mongodb/rerank-3-lite": {
        readonly kind: "reranking";
        readonly zeroRetention: false;
        readonly provider: "voyageai";
    };
    readonly "openrouter/cohere/rerank-5-pro": {
        readonly kind: "reranking";
        readonly zeroRetention: true;
        readonly provider: "cohere";
    };
    readonly "openrouter/cohere/rerank-5-fast": {
        readonly kind: "reranking";
        readonly zeroRetention: true;
        readonly provider: "cohere";
    };
    readonly "cloudflare/typesafe/jev": {
        readonly kind: "decision";
        readonly zeroRetention: false;
        readonly contextTokens: 32000;
    };
    readonly "cloudflare/typesafe/jev-1.14.0": {
        readonly kind: "decision";
        readonly zeroRetention: false;
        readonly contextTokens: 32000;
    };
};
```

### hostedEmbedder

```ts
/** A hosted embedder: its key comes from the named environment variable, its client is built on first use. */
function hostedEmbedder(options: HostedOptions): HostedEmbedder;
```

### hostedReranker

```ts
/** A reranker on a hosted route: each words search sends it the query and the leading documents' passages. */
function hostedReranker(name: HostedRerankerName, options?: HostedRerankerOptions): Reranker;
```

### HostedDescriptor

```ts
/** What a hosted embedder says about itself; holds the variable's name, never the key. */
interface HostedDescriptor {
  route: RouteName;
  vendor: string;
  model: string;
  keyEnv?: string;
  profile?: string;
  retention: Retention;
  inputs: HostedInput[];
}
```

### HostedEmbedder

```ts
interface HostedEmbedder extends Embedder {
  readonly hosted: HostedDescriptor;
  /** The caller's token counter (`HostedOptions.countTokens`), if given. */
  readonly countTokens?: (text: string) => number;
  /** Present when the model takes documents: each item is one page image. */
  embedDocuments?: (pages: Uint8Array[]) => Promise<Float32Array[]>;
  /** The last 1000 successful requests, oldest first. */
  readonly usage: readonly HostedUsage[];
  /** What this embedder's responses have reported costing so far. */
  spent(): HostedSpend;
}
```

### HostedInput

```ts
/** What a hosted model may take: the engine's inputs, and document pages (each a page image). */
type HostedInput = EmbedderInput | "document";
```

### HostedOptions

```ts
interface HostedOptions {
  route: RouteName;
  vendor: string;
  model: string;
  /**
   * Where the credential comes from, exactly one: the environment variable that holds the API key
   * (the key itself is never passed in), or a named AWS profile (route `bedrock` only).
   */
  key:
    | {
        keyEnv: string;
      }
    | {
        profile: string;
      };
  dimension?: number;
  inputs?: HostedInput[];
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  baseUrl?: string;
  region?: string;
  /** Cloudflare identifier variable names, defaulting to CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID. */
  accountIdEnv?: string;
  gatewayIdEnv?: string;
  /**
   * The model's own tokenizer, when the caller has one: tokens of one text. With it `pending()`
   * counts tokens and prices text from the table; without it text has no price (`"unknown"`).
   */
  countTokens?: (text: string) => number;
  /** Polling for the inputs the model embeds as jobs (video, audio, some images). */
  jobs?: {
    pollIntervalMs?: number;
    timeoutMs?: number;
  };
  /** Route only to providers that do not collect data; openrouter only. */
  dataCollection?: "deny";
  /** The OpenRouter provider slug to pin; openrouter only. Default: the one docs/openrouter.md lists; required for a model it does not list. */
  provider?: string;
  /**
   * `"zero"` (default) asks the cloudflare, gateway and openrouter routes for zero data retention; a model with no such host fails with its typed error.
   * `"provider-terms"` omits that request, so inputs go under the serving host's own retention terms (openrouter pins the catalog's retaining host where it has one).
   * Every direct vendor route follows the caller's own vendor account and requires `"provider-terms"`, as do Google's and OpenAI's own models on the cloudflare route.
   */
  retention?: Retention;
  /** Called after each successful request with what it used and cost. An error it throws reaches the caller as thrown and stops the call; that request is already in `usage`. */
  onUsage?: (usage: HostedUsage) => void;
}
```

### HostedRerankerName

```ts
/** Any reranking model of a route, or a decision model in `HOSTED_RERANKERS`. */
type HostedRerankerName =
  | `gateway/${string}/${string}`
  | `openrouter/${string}/${string}`
  | `cloudflare/@cf/${string}/${string}`
  | "cloudflare/typesafe/jev"
  | "cloudflare/typesafe/jev-1.14.0";
```

### HostedRerankerOptions

```ts
interface HostedRerankerOptions {
  /** The environment variable holding the route's key; when absent `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY` or `CLOUDFLARE_API_TOKEN`. */
  keyEnv?: string;
  /** Cloudflare identifier variable names, defaulting to CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID. */
  accountIdEnv?: string;
  gatewayIdEnv?: string;
  /** `"zero"` (default) asks for zero data retention. A model that cannot be asked for it on its route needs `"provider-terms"`. */
  retention?: Retention;
  /** How long to wait for the scores, in milliseconds; 5,000 when absent. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Another address for the route. */
  baseUrl?: string;
  /** Called after each request with what the route reported: the tokens read and the dollars charged. */
  onUsage?: (usage: HostedRerankerUsage) => void;
}
```

### HostedRerankerUsage

```ts
interface HostedRerankerUsage {
  /** `<vendor>/<model>`. */
  model: string;
  /** Passages in the request. */
  count: number;
  promptTokens?: number;
  usd?: number;
}
```

### HostedSpend

```ts
/** What the responses reported, summed; never estimated from the price table. */
interface HostedSpend {
  /** Route responses that came back with vectors. */
  requests: number;
  /** Dollars the responses reported, or `"unknown"` once any counted response reported none. */
  usd: number | "unknown";
  billedUnits: Record<string, number>;
}
```

### HostedUsage

```ts
/** One successful request: its size and what the service reported, never an estimate and never the key. */
interface HostedUsage {
  route: RouteName;
  vendor: string;
  model: string;
  input: HostedInput;
  /** Inputs in the request. */
  count: number;
  promptTokens?: number;
  /** As the service reports it (openrouter: credits). */
  cost?: number;
  isByok?: boolean;
}
```

### PriceRow

```ts
/** One published price: what `input` costs on `route` for `model`, and the page that says so. */
interface PriceRow {
  route: RouteName;
  vendor: string;
  model: string;
  input: HostedInput;
  unit: PriceUnit;
  /** US dollars per `unit`, or `"unknown"` when the vendor's page does not state it. */
  usd: number | "unknown";
  source: string;
}
```

### PriceUnit

```ts
type PriceUnit =
  | "1M tokens"
  | "image"
  | "1M pixels"
  | "audio second"
  | "audio minute"
  | "video second"
  | "video minute";
```

### Retention

```ts
/** Whether a gateway request asks for zero data retention, or accepts the serving host's own terms. */
type Retention = "zero" | "provider-terms";
```

### RouteName

```ts
type RouteName =
  | "cloudflare"
  | "gateway"
  | "openrouter"
  | "openai"
  | "google"
  | "mistral"
  | "bedrock"
  | "cohere"
  | "voyage"
  | "jina"
  | "twelvelabs";
```

### Units

```ts
/** The work of one request, as counted by the caller. */
interface Units {
  texts: number;
  /** Tokens of all the texts; absent when not counted. */
  tokens?: number;
  images: number;
  /** Pixels of all the images; absent when not measured. */
  pixels?: number;
  /** Audio clips. */
  audio: number;
  /** Seconds of all the audio clips; absent when not measured. */
  audioS?: number;
  /** Video clips. */
  video: number;
  /** Seconds of all the video clips; absent when not measured. */
  videoS?: number;
}
```

## Audio and video

### resolveFfmpeg

```ts
/** An FFmpeg: the named one, else the first on PATH, else the build `gidx setup` installed in the models folder. */
function resolveFfmpeg(o?: FfmpegLookup): string | null;
```

### FfmpegLookup

```ts
interface FfmpegLookup {
  ffmpeg?: string;
  env?: NodeJS.ProcessEnv;
  modelsDir?: string;
}
```

## Stores and collections

### blobKey

```ts
const blobKey: (sha256: string) => string;
```

### checkFields

```ts
/** Returns the declaration when every name and type is valid; otherwise throws `invalid_input`. */
function checkFields(fields: Fields): Fields;
```

### listCollections

```ts
/** Every collection of the store, sorted by name. */
function listCollections(store: StoreSpec, o?: ReadOptions): Promise<CollectionInfo[]>;
```

### openBlobSource

```ts
function openBlobSource(settings: BlobSourceSettings): Promise<BlobSource>;
```

### BlobLimits

```ts
interface BlobLimits {
  maxBytes: number;
  signal: AbortSignal;
}
```

### BlobRead

```ts
type BlobRead =
  | {
      found: true;
      bytes: Uint8Array;
    }
  | {
      found: false;
      reason: "missing" | "refused";
    }
  | {
      found: false;
      reason: "mismatch";
      actual: string;
    };
```

### BlobSource

```ts
/** Media by hash, from `openBlobSource`. */
interface BlobSource {
  /** The source's URI, without credentials. */
  readonly uri: string;
  /** Reads `<root>/sha256/<hex>`, verified against its hash by the store. */
  read(sha256: string, limits?: BlobLimits): Promise<BlobRead>;
}
```

### BlobSourceSettings

```ts
interface BlobSourceSettings {
  /** A folder path, file:///root, https://host/base or s3://bucket[/prefix]. */
  uri: string;
  /** An s3:// source only: the S3-compatible endpoint (R2, MinIO, ...) and the region. */
  options?: {
    endpoint?: string;
    region?: string;
  };
  /** An s3:// source only: the names of the variables holding its credentials. */
  credentialsEnv?: Pick<CredentialsEnv, "accessKeyId" | "secretAccessKey" | "sessionToken">;
  /** The environment credentials are read from; process.env when absent. */
  env?: Record<string, string | undefined>;
  /** The fetch an https:// source reads with; the global fetch when absent. */
  fetch?: typeof fetch;
}
```

### BuiltFrom

```ts
interface BuiltFrom {
  head: string;
  at: string;
}
```

### CollectionInfo

```ts
interface CollectionInfo {
  name: string;
  /** The store's recorded embedders, shared by every collection in it; empty before the first write. */
  spaces: EmbedderRecord[];
  /** Documents the store's sources ledger records for the collection. */
  documents: number;
  builtFrom: BuiltFrom | null;
}
```

### CredentialsEnv

```ts
/** The names of the environment variables that hold each credential; the values never appear here. */
interface CredentialsEnv {
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}
```

### EmbedderRecord

```ts
/** What made one space's vectors; a store holds one per space. */
interface EmbedderRecord {
  id: string;
  revision: string;
  dimension: number;
  /** The retention terms a hosted space's vectors were made under; absent for a local space. */
  retention?: Retention;
  localEndpoint?: LocalEndpoint;
}
```

### FieldType

```ts
/** The type of one declared field. `version` is a string whose `<` and `>` order as versions. */
type FieldType = "string" | "number" | "strings" | "version";
```

### FieldValue

```ts
type FieldValue = string | number | string[];
```

### Fields

```ts
/** A collection's declaration: its field names and their types. */
type Fields = Readonly<Record<string, FieldType>>;
```

### FilterOp

```ts
type FilterOp = "=" | "!=" | "<" | ">" | "<=" | ">=" | "has" | "in";
```

### FilterTerm

```ts
/**
 * A parsed filter term; a store never receives an unparsed string. All terms must match. `in`
 * keeps a row whose field is one of `value` (an empty list keeps none).
 */
type FilterTerm = {
  access?: boolean;
} & (
  | {
      field: string;
      op: Exclude<FilterOp, "in">;
      value: Scalar;
    }
  | {
      field: string;
      op: "in";
      value: Scalar[];
    }
);
```

### IndexFormat

```ts
interface IndexFormat {
  formatVersion: number;
  groveIndexVersion: string;
  lanceVersion: string;
}
```

### ObjectStoreSettings

```ts
interface ObjectStoreSettings {
  uri: string;
  options?: {
    endpoint?: string;
    region?: string;
  };
  credentialsEnv?: CredentialsEnv;
}
```

### Provenance

```ts
/** Where a document came from. */
interface Provenance {
  /** `"push"` for a document an agent pushed, `"folder"` for a folder, else a source's own origin. */
  origin: string;
  via?: string;
  sourceUri?: string;
  retrievedAt?: string;
  pushedAt?: string;
  /** The MCP client, as read from the handshake. */
  client?: {
    name: string;
    version: string;
  };
  /** The path of a pushed `file` on the index's machine; the file itself is not kept. */
  sourcePath?: string;
  /** The sha256 and size of the pushed body (for a canonical `document`, of its JSON). */
  sha256?: string;
  size?: number;
  mediaType?: string;
  /** What made the canonical document from the body; image and audio bodies have none. */
  converter?: {
    id: string;
    revision: string;
  };
}
```

### RemovalStatus

```ts
/** Whether every copy of removed documents is gone. */
interface RemovalStatus {
  complete: boolean;
  /**
   * When the oldest removal with a copy left was made. Every earlier one is complete. Absent while
   * that is not known, as when the index's copy in a bucket still has files to delete, or for some
   * minutes on a server that took the index over, while its disk can hold copies from before.
   */
  since?: string;
  /**
   * Collections with documents in the tables of earlier embedders and none in the current one.
   * Those tables can hold removed documents too, until each collection is rebuilt.
   */
  rebuild?: string[];
  /**
   * The snapshots that can still hold removed documents, on a server that takes them. Each goes at
   * its `until`. `complete` is about the index and its copy alone.
   */
  backups?: SnapshotRef[];
  /** Set when the place of the snapshots could not be read, so any of them may hold some. */
  backupsUnread?: true;
  /** Why a file that can hold removed documents was not deleted. It is tried again after a start. */
  error?: {
    code: string;
    message: string;
    hint?: string;
  };
}
```

### Scalar

```ts
/** The store interface: one place for the vector database vendor. */
type Scalar = string | number | boolean;
```

### SidecarFields

```ts
type SidecarFields = Record<string, FieldValue | boolean>;
```

### StoreSpec

```ts
type StoreSpec =
  | {
      memory: true;
    }
  | {
      dir: string;
      /**
       * The most bytes the folder may take; as many as its disk has room for when absent. A save
       * that would pass it fails with `disk_full`, while searches and removals go on.
       */
      diskLimit?: number;
      /**
       * Where the folder keeps a copy of itself: an `s3://bucket/prefix` address. The program
       * publishes what is saved there after each answer; a removal waits for it. With
       * `savedInCopy`, for a disk that does not outlive its server, every save waits for it, a
       * search shows only what the copy holds, and the program starts by taking the copy over
       * and making the folder what the copy holds.
       */
      copy?: ObjectStoreSettings & {
        env?: Record<string, string | undefined>;
        savedInCopy?: boolean;
        /**
         * Another place in a bucket, for snapshots of the index: one every `everyMs`, each kept
         * for `keepMs`, 30 days when absent.
         */
        backup?: ObjectStoreSettings & {
          env?: Record<string, string | undefined>;
          everyMs?: number;
          keepMs?: number;
        };
      };
    };
```

## Web pages

### ScriptedCapture

```ts
/** Deterministic and offline of any browser: fetches the page and paints one solid band per `<section`. */
class ScriptedCapture implements Capture {
  readonly id = "scripted";
  readonly captured: string[];
  constructor(options?: {
    fetch?: typeof fetch;
  });
  capture(url: string, { viewport }: CaptureOptions): Promise<Required<CapturedPage>>;
}
```

### WEB_FIELDS

```ts
const WEB_FIELDS: Fields;
```

### WEB_ORIGIN

```ts
const WEB_ORIGIN = "web";
```

### playwrightCapture

```ts
function playwrightCapture(options?: PlaywrightCaptureOptions): Capture;
```

### readBrowserChoice

```ts
/** The recorded choice; {} when none was recorded. Unreadable JSON → invalid_input naming the file. */
function readBrowserChoice(stateDir: string): Promise<BrowserChoice>;
```

### setupWeb

```ts
/** With no choice, installs the Chromium headless shell through playwright-core's installer; with a channel or a remote browser, installs nothing. Records the choice either way. */
function setupWeb(o: SetupWebOptions): Promise<{
  browser: BrowserChoice;
  file: string;
  installed: string[];
}>;
```

### webSource

```ts
function webSource(o: WebSourceOptions): Source;
```

### BrowserChoice

```ts
interface BrowserChoice {
  channel?: string;
  connect?: string;
  connectOverCDP?: string;
}
```

### Capture

```ts
/** What renders a page; GroveIndex ships `playwrightCapture` and `ScriptedCapture`. */
interface Capture {
  /** Recorded as the document's provenance `via`. */
  readonly id: string;
  capture(url: string, options: CaptureOptions): Promise<CapturedPage>;
  [serverCapture]?(
    document: FetchedPage,
    viewport: Viewport,
    maxTiles: number,
  ): Promise<ProcessedPage>;
  /** Releases the browser; called once a listing is done. */
  close?(): Promise<void>;
}
```

### CaptureOptions

```ts
interface CaptureOptions {
  viewport: Viewport;
}
```

### CapturedPage

```ts
/** One page as a browser rendered it. */
interface CapturedPage {
  /** The URL after redirects. */
  finalUrl: string;
  /** The main document's HTTP status; 0 when unknown. */
  status: number;
  /** The main document's response headers, names lower-case. */
  headers: Record<string, string>;
  /** The rendered DOM as HTML. */
  html: string;
  title: string;
  /** PNG of the first viewport; cut from the top of `fullPage` when absent. */
  viewport?: Uint8Array;
  /** PNG of the whole page. With no picture at all, the page is indexed by its text. */
  fullPage?: Uint8Array;
}
```

### FetchedPage

```ts
interface FetchedPage {
  url: string;
  body: Uint8Array;
  status: number;
  headers: Record<string, string>;
}
```

### PlaywrightCaptureOptions

```ts
interface PlaywrightCaptureOptions {
  /** A browser channel to launch instead of the headless shell, e.g. "chrome" for an installed Chrome. */
  channel?: string;
  /** The installed headless shell to launch (`browserExecutable`); Playwright's own lookup when absent. */
  executablePath?: string;
  /** A Playwright browser server's WebSocket endpoint (`chromium.connect`). */
  connect?: string;
  /** A Chrome DevTools Protocol endpoint (`chromium.connectOverCDP`). */
  connectOverCDP?: string;
  /** The navigation timeout; 30 s when absent. */
  timeoutMs?: number;
}
```

### ProcessedPage

```ts
interface ProcessedPage {
  page: CapturedPage;
  tiles: Uint8Array[];
}
```

### SetupWebOptions

```ts
interface SetupWebOptions extends BrowserChoice {
  stateDir: string;
  /** Runs playwright-core's installer with these arguments; tests pass a stand-in. */
  install?: (args: string[]) => Promise<void>;
  onProgress?: (message: string) => void;
}
```

### Viewport

```ts
interface Viewport {
  width: number;
  height: number;
}
```

### WebSourceOptions

```ts
interface WebSourceOptions {
  urls?: string[];
  urlFile?: string;
  sitemap?: string;
  /** Renders changed pages; called at most once per listing, and only when a page needs capture. Give this or `captureWith`. */
  capture?: () => Capture | Promise<Capture>;
  /**
   * A service that captures changed pages in place of `capture`, such as GroveConvert's
   * `contextDevCapture`. A page it is asked for has its address sent there and may cost money;
   * `pendingSource` counts those pages first and asks it for none.
   */
  captureWith?: PageCapture;
  /** "provider-terms" lets `captureWith` be sent addresses under its own retention terms; "zero" (the default) refuses such a service. */
  retention?: Retention;
  /** Whether the index holds a page. With it, a page the service was too slow for, never captured and not indexed, is left out; else that stops the run. */
  isIndexed?: (url: string) => Promise<boolean>;
  /** GroveIndex's state directory; captures are kept under <stateDir>/web/pages. */
  stateDir: string;
  viewport?: Viewport;
  /** false skips robots.txt: the explicit override. */
  robots?: boolean;
  /** Capture every page again, whatever its validators say. */
  force?: boolean;
  /** For robots.txt, the sitemap and conditional requests. */
  fetch?: typeof fetch;
  maxTiles?: number;
  /**
   * Called for each URL left out or not captured this run, with why: "robots.txt" or "HTTP <status>"
   * when it is left out; "robots.txt unavailable", "unreachable" or "HTTP <status>" (5xx, 408, 425
   * or 429) when the host failed or was busy, and then
   * ", stored capture kept" when an earlier capture stays listed in its place. What `captureWith`
   * says of a page is "<service>: <reason>".
   */
  onSkip?: (url: string, reason: string) => void;
}
```

## Public search

### LICENCES

```ts
const LICENCES: readonly ["cc0", "pdm", "by", "by-sa", "by-nc", "by-nd", "by-nc-sa", "by-nc-nd"];
```

### PUBLIC_MEDIA

```ts
/** The kinds of media a provider can search. */
const PUBLIC_MEDIA: readonly ["image", "audio", "video"];
```

### PUBLIC_USER_AGENT

```ts
/** The User-Agent every provider request sends: names GroveIndex, its version and where to reach it. */
const PUBLIC_USER_AGENT: string;
```

### SITE_LICENCES

```ts
/** Licences that are a provider site's own terms, not a Creative Commons code. */
const SITE_LICENCES: readonly ["unsplash", "pexels", "pixabay"];
```

### commonsProvider

```ts
function commonsProvider(o?: CommonsOptions): PublicProvider;
```

### fusePublic

```ts
/** One list of index and public hits, by RRF over the two lists, each kept whole. */
function fusePublic(indexHits: IndexHit[], publicHits: PublicHit[], limit?: number): FusedHit[];
```

### isLicence

```ts
/** True for a known licence code, a site licence or "unknown". */
const isLicence: (s: string) => s is PublicLicence;
```

### normaliseLicence

```ts
/** Normalises a provider's licence text ("CC BY-SA 4.0", "cc-by-sa-4.0", "by-sa", "CC0", "cc0-1.0", "pd", "pdm", "Public domain") to { licence, version? }; anything unrecognised is { licence: "unknown" }. */
function normaliseLicence(text: string | undefined | null): {
  licence: KnownLicence | "unknown";
  version?: string;
};
```

### openverseProvider

```ts
/** Openverse, anonymous by default; OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET raise its limits. */
function openverseProvider(o?: OpenverseOptions): PublicProvider;
```

### pexelsProvider

```ts
/** Pexels, keyed by PEXELS_API_KEY. All its photos share the Pexels licence, so a request that excludes "pexels" is answered with no hits and no request. */
function pexelsProvider(o?: PexelsOptions): PublicProvider;
```

### pixabayProvider

```ts
/** Pixabay, keyed by PIXABAY_API_KEY. Its terms ask that API replies be cached for 24 hours, so replies are kept in memory by request URL for that long. All its images share the Pixabay licence, so a request that excludes "pixabay" is answered with no hits and no request. */
function pixabayProvider(o?: PixabayOptions): PublicProvider;
```

### providerFetch

```ts
function providerFetch(
  ctx: PublicContext,
  purpose: PublicCallPurpose,
  url: string,
  init?: RequestInit,
): Promise<Response>;
```

### publicProviders

```ts
/** Every provider GroveIndex knows. Keyed and paid ones are called only when named. */
function publicProviders(o?: { env?: NodeJS.ProcessEnv }): PublicProvider[];
```

### savePublic

```ts
/**
 * Copies a public hit into `<folder>/public/<provider>/` with a hidden sidecar of its provenance
 * (provider, licence, licence version and URL, attribution, landing page, creator), after the
 * provider's own save step. An image saves its file, an audio hit its clip, and a video hit its
 * poster image, which the folder source indexes as a still: its sidecar carries `media: video`
 * and the video's own URL as `mediaUrl`, beside the licence and attribution. The poster is what
 * ranks the video in the image space, as it does in search.
 */
function savePublic(
  hit: PublicCandidate & {
    provider: string;
    media?: PublicMedia;
  },
  o: SavePublicOptions,
): Promise<SavedPublic>;
```

### searchPublic

```ts
function searchPublic(query: PublicQuery, o: SearchPublicOptions): Promise<PublicResult>;
```

### unsplashProvider

```ts
/** Unsplash, keyed by UNSPLASH_ACCESS_KEY. All its photos share the Unsplash licence, so a request that excludes "unsplash" is answered with no hits and no request. */
function unsplashProvider(o?: UnsplashOptions): PublicProvider;
```

### CommonsOptions

```ts
interface CommonsOptions {
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The MediaWiki API endpoint; defaults to env.GROVEINDEX_COMMONS_URL, then Wikimedia Commons. */
  apiUrl?: string;
}
```

### FusedHit

```ts
type FusedHit =
  | {
      source: "index";
      rank: number;
      score: number;
      hit: IndexHit;
    }
  | {
      source: "public";
      rank: number;
      score: number;
      hit: PublicHit;
    };
```

### KnownLicence

```ts
type KnownLicence = (typeof LICENCES)[number];
```

### OpenverseOptions

```ts
interface OpenverseOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_OPENVERSE_URL ?? "https://api.openverse.org" */
  baseUrl?: string;
}
```

### PexelsOptions

```ts
interface PexelsOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_PEXELS_URL ?? "https://api.pexels.com" */
  baseUrl?: string;
}
```

### PixabayOptions

```ts
interface PixabayOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_PIXABAY_URL ?? "https://pixabay.com" */
  baseUrl?: string;
  /** Milliseconds clock for the reply cache; default Date.now. */
  now?: () => number;
}
```

### PublicCall

```ts
/** One HTTP request made to a provider. `status` is null when no response came; `error` then says why. */
interface PublicCall {
  provider: string;
  purpose: PublicCallPurpose;
  method: string;
  url: string;
  status: number | null;
  error?: string;
}
```

### PublicCallPurpose

```ts
/** "download" fetches the full image when saving; "track" is a call the provider asks for when a hit is saved. */
type PublicCallPurpose = "token" | "search" | "thumbnail" | "preview" | "download" | "track";
```

### PublicCandidate

```ts
/** One result as a provider returns it, before local ranking. */
interface PublicCandidate {
  /** The provider's own id of the work. */
  id: string;
  title: string;
  /** The media file's URL (image, audio or video), when reported. */
  url?: string;
  /** A small picture to embed (for video, its poster); absent when the provider gives none. */
  thumbnail?: string;
  /** Length in seconds, when reported. */
  duration?: number;
  /** URL of the clip embedded to rank an audio hit. */
  preview?: string;
  /** A credit the provider's terms ask be shown with the hit. */
  credit?: string;
  /** The page describing the work at its source. */
  landing: string;
  licence: PublicLicence;
  licenceVersion?: string;
  licenceUrl?: string;
  creator?: string;
  /** Text crediting the work as its licence asks, built only from what the provider reported. */
  attribution: string;
  /** The provider's description text. */
  description?: string;
  /** The link back to the provider that its rules require be shown with the hit. */
  backlink?: string;
  /** An endpoint the provider asks to be called when the hit is saved or downloaded. */
  downloadLocation?: string;
}
```

### PublicContext

```ts
/** What searchPublic gives a provider: a fetch that records each call in the result. */
interface PublicContext {
  fetch(purpose: PublicCallPurpose, url: string, init?: RequestInit): Promise<Response>;
}
```

### PublicHit

```ts
/** A ranked public hit: always carries its provider, landing page, licence and attribution. */
interface PublicHit extends PublicCandidate {
  provider: string;
  media: PublicMedia;
  rank: number;
  score: number;
  signals: PublicSignal[];
}
```

### PublicLicence

```ts
/** A licence code; "unknown" when the provider did not report one we recognise. Never a guess. */
type PublicLicence = KnownLicence | SiteLicence | "unknown";
```

### PublicMedia

```ts
type PublicMedia = (typeof PUBLIC_MEDIA)[number];
```

### PublicProvider

```ts
/** A public image library, queried live. Each provider is one file; any key it uses comes only from the environment. */
interface PublicProvider {
  readonly id: string;
  /** True when each call costs money. A provider with `paid` or a `credential` is called only when the caller names it. */
  readonly paid: boolean;
  /** The environment variable holding its key and whether it is set; a provider with a credential is keyed. */
  readonly credential?: {
    variable: string;
    present: boolean;
  };
  readonly rules: PublicRules;
  /** The kinds of media it searches; absent means ["image"]. */
  readonly media?: readonly PublicMedia[];
  /** When present, every candidate has this licence. */
  readonly siteLicence?: SiteLicence;
  /** The requests its search would make now (default 1); 0 when a cached reply would answer. */
  plan?(request: PublicSearchRequest): number;
  /** What the provider's rules ask when a hit is saved, before the image is downloaded. */
  save?(hit: PublicCandidate, ctx: PublicContext): Promise<void>;
  /** Candidates in the provider's own order, best first. */
  search(request: PublicSearchRequest, ctx: PublicContext): Promise<PublicCandidate[]>;
  /** The thumbnail's encoded bytes. */
  thumbnail(candidate: PublicCandidate, ctx: PublicContext): Promise<Uint8Array>;
  /**
   * The encoded bytes of an audio candidate's preview clip, at most PREVIEW_MAX_BYTES (readCapped);
   * needed by a provider that lists "audio". Search embeds its first PREVIEW_MAX_SECONDS.
   */
  preview?(candidate: PublicCandidate, ctx: PublicContext): Promise<Uint8Array>;
}
```

### PublicQuery

```ts
interface PublicQuery {
  /** Required, non-empty after trim: providers are searched by words only. */
  words: string;
  /** default "image" */
  media?: PublicMedia;
  /** Re-ranks the candidates the words found; never adds any. Base64 image (image, video) or audio (audio), or a vector of the space the kind ranks in. */
  like?:
    | {
        image: string;
      }
    | {
        audio: string;
      }
    | {
        vector: number[];
      };
  /** Provider ids to call; default every provider that is neither paid nor keyed. A paid or keyed one is called only when named here. */
  providers?: string[];
  /** default 10 */
  limit?: number;
  licences?: PublicLicence[];
  /** Validate and report what would be requested, without any request or embedding. */
  dryRun?: boolean;
  /** With a paid (hosted) embedder: send the words, every thumbnail and the `like` image to it. Without it such an embedder is refused before any request. */
  embedQuery?: boolean;
}
```

### PublicResult

```ts
interface PublicResult {
  hits: PublicHit[];
  /** Every HTTP request made to a provider, in the order made. */
  calls: PublicCall[];
  /** The providers called, with the rules they declare. */
  providers: {
    id: string;
    paid: boolean;
    rules: PublicRules;
  }[];
  /** How many of `calls` went to a paid provider. */
  paidCalls: number;
  /** Per provider, the requests the search would make; thumbnails and previews are upper bounds. */
  planned: {
    provider: string;
    paid: boolean;
    search: number;
    thumbnails: number;
    previews: number;
  }[];
  /** The sum of planned search, thumbnails and previews. */
  plannedCalls: number;
  dryRun: boolean;
}
```

### PublicRules

```ts
/** How a provider lets its results be kept and linked. */
interface PublicRules {
  /** "query": thumbnails, vectors and replies live for one query only; { seconds }: the provider's API replies are kept in memory that long, as its terms require. */
  cache:
    | "query"
    | {
        seconds: number;
      };
  /** Whether a hit may be copied into a collection. */
  save: boolean;
  /** Whether a caller may embed the provider's image URLs directly in its own pages. */
  hotlink: boolean;
  /** The provider's rule in words. */
  note: string;
}
```

### PublicSearchRequest

```ts
interface PublicSearchRequest {
  words: string;
  /** The most candidates wanted. */
  limit: number;
  /** When given, only these licences are wanted (a provider may filter server-side; searchPublic filters again). */
  licences?: PublicLicence[];
  /** The kind of media wanted, default "image"; searchPublic always sets it. */
  media?: PublicMedia;
}
```

### PublicSignal

```ts
interface PublicSignal {
  signal: PublicSignalName;
  rank: number;
  score: number;
}
```

### PublicSignalName

```ts
type PublicSignalName = "provider" | "words-image" | "words-audio" | "words-text" | "example";
```

### SavePublicOptions

```ts
interface SavePublicOptions {
  folder: string;
  providers: PublicProvider[];
  /** default globalThis.fetch */
  fetch?: typeof fetch;
}
```

### SavedPublic

```ts
interface SavedPublic {
  /** The saved file's id in the folder: its path relative to the folder, with `/`. */
  id: string;
  /** The saved file's absolute path. */
  path: string;
  /** What the sidecar records, which the folder source adds to the document's fields. */
  fields: Record<string, string>;
  /** Every request made to save it, in order. */
  calls: PublicCall[];
}
```

### SearchPublicOptions

```ts
interface SearchPublicOptions {
  /** Ranks the thumbnails; a dry run needs none. */
  embedder?: Embedder;
  providers: PublicProvider[];
  /** Ranks audio previews: an embedder of the audio-text space, with embedAudio. */
  audioEmbedder?: Embedder;
  /** The FFmpeg binary that decodes previews that are not WAV. */
  ffmpeg?: string;
  /** Where `gidx setup` installed FFmpeg; the default models folder when absent. */
  modelsDir?: string;
  /** default globalThis.fetch */
  fetch?: typeof fetch;
}
```

### SiteLicence

```ts
type SiteLicence = (typeof SITE_LICENCES)[number];
```

### UnsplashOptions

```ts
interface UnsplashOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_UNSPLASH_URL ?? "https://api.unsplash.com" */
  baseUrl?: string;
}
```

## Server and access

### createKey

```ts
function createKey(options: z.infer<typeof policy>): {
  secret: string;
  entry: KeyEntry;
};
```

### createMetricsKey

```ts
/** A credential for `/metrics` alone. */
function createMetricsKey(options?: { label?: string }): {
  secret: string;
  entry: MetricsKeyEntry;
};
```

### createSigningKeyPair

```ts
function createSigningKeyPair(options: z.infer<typeof signingPolicy>): {
  secret: string;
  entry: SigningKeyEntry;
};
```

### mintToken

```ts
/** A token for the documents a signing key may read, or fewer. Mint it where the key is safe. */
function mintToken(o: TokenOptions): Promise<string>;
```

### startServer

```ts
function startServer(o: ServerOptions): Promise<RunningServer>;
```

### KeyEntry

```ts
type KeyEntry = z.infer<typeof keyEntry>;
```

### Mcp

```ts
type Mcp = {
  (request: Request): Promise<Response>;
};
```

### MetricsKeyEntry

```ts
type MetricsKeyEntry = z.infer<typeof metricsKeyEntry>;
```

### QueryCaps

```ts
interface QueryCaps {
  maxLimit: number;
  /** Words a keyword search looks for in one query. The text models read the first few hundred. */
  maxWords: number;
  maxLike: number;
  maxLikeBytes: number;
  maxCollections: number;
  maxFilterTerms: number;
  /** Values in the `in` lists of one request's filter. */
  maxFilterValues: number;
  /** Ids one `outliers` compares. */
  maxOutlierIds: number;
  /** Ids one `held-documents` asks for. */
  maxHeldIds: number;
  maxConcurrentReads: number;
}
```

### RunningServer

```ts
/** What `startServer` returns: a server in this process. */
interface RunningServer {
  /** Where it listens; `http://localhost` for a local socket or when it does not listen. */
  url: string;
  /** Answers one request in this process, as a request to `url` is answered. */
  fetch(request: Request): Promise<Response>;
  /**
   * Opens the stores and loads the query models, after which `/readyz` answers 200 and the waiting
   * jobs go on. Fails with what keeps the server from being ready; call it again to retry.
   */
  warm(): Promise<void>;
  /** Makes a follower whose saves wait for the copy the writer of that copy. `/writez` then answers 200. */
  takeOver(): Promise<void>;
  close(): Promise<void>;
}
```

### ServerOptions

```ts
interface ServerOptions
  extends Omit<
    TenantOptions,
    "onStep" | "onDamage" | "onUndeleted" | "onBeside" | "onUpkeep" | "onPublished"
  > {
  keys: KeyEntry[];
  signingKeys?: SigningKeyEntry[];
  /** Credentials for `/metrics`, which no other credential opens. */
  metricsKeys?: MetricsKeyEntry[];
  tokenLifetimeCeilingS?: number;
  /** How far ahead of this clock a token's `iat` may be, in seconds; 60 when absent. */
  clockSkewS?: number;
  socket?: string;
  host?: string;
  /** False opens no port; the caller passes requests to the server's `fetch`. */
  listen?: boolean;
  /** Takes each log line, one JSON object without a line break; stdout when absent. */
  log?: (line: string) => unknown;
  /** 0 picks any free port. */
  port?: number;
  /** The largest request body in bytes; 256 MiB when absent. */
  bodyLimit?: number;
  /** The bytes LanceDB's caches may hold in this process; a quarter of the memory the process may use when absent. */
  cacheLimit?: number;
  /** The most bytes of request bodies held at once; an eighth of the memory the process may use when absent. */
  bodyBudget?: number;
  /** How long `close()` waits for the requests and the jobs' documents in progress, in milliseconds; 20000 when absent. */
  stopTimeoutMs?: number;
  /**
   * Told when the server found its index damaged and the index's copy in a bucket, which has every
   * answered save, can repair it. The server answers `unavailable` from then on: close it and start
   * it again, and the start restores every file. Without this the server goes on with the damage.
   */
  onDamaged?: () => void;
  /**
   * Told when the index went back to a snapshot. The server answers `unavailable` from then on:
   * close it and start it again, and the start makes the folder what was restored. Without this a
   * restore is refused.
   */
  onRestored?: () => void;
  /** What is known of this server's own run. `status` answers it, and a region that was not wanted is logged. */
  run?: ServerRun;
}
```

### SigningKeyEntry

```ts
type SigningKeyEntry = z.infer<typeof signingKeyEntry>;
```

### TenantOptions

```ts
interface TenantOptions
  extends Pick<
    SurfaceOptions,
    | "collection"
    | "embedder"
    | "spaces"
    | "models"
    | "speech"
    | "language"
    | "convertWith"
    | "reranker"
    | "rerankWith"
    | "embedWords"
    | "removeSecrets"
  > {
  queryCaps?: Partial<QueryCaps>;
  /** How long the sandbox may take to read one file or pushed document and cut it into passages, in
   * milliseconds; 600,000 when absent. */
  documentTimeoutMs?: number;
  /** Told when each upkeep of the folder and each publish of its copy begins and is over, on its writer. */
  onBeside?: OnBeside;
  /** Already-open collections, closed by their owner. Supply either indexes or store. */
  indexes?: Index[];
  /** Keep local file addresses and provenance paths in answers. */
  showPaths?: boolean;
  /** The store whose selected collection the server opens and closes. */
  store?: StoreSpec;
  /**
   * The embedder to change to, in place of `embedder`, or the one before the change. The server
   * uses whichever of the two the index records.
   */
  nextEmbedder?: SurfaceOptions["embedder"];
  /** Fields the store's collection declares besides the built-in ones. */
  fields?: Fields;
  /** The content-addressed source byte-less views are read from: `<root>/sha256/<hex>`. */
  blobSource?: BlobSourceSettings;
  /** Serves /mcp behind the same authentication and body limit. */
  mcp?: Mcp;
  /** Build an MCP handler over the server's collection, which writes as its HTTP requests do. */
  mcpForIndex?: (index: Index, state: string) => Mcp;
  /**
   * Follows the copy that the store's `copy` names, in the store's folder, and only reads: the
   * server downloads the copy, answers searches from it and keeps up with its writer.
   */
  follow?: boolean;
  /**
   * Has a second server take the index over by itself once the one that writes it is silent. Every
   * server of the index has this setting, and which of them writes is settled at its start. A
   * save waits for the copy. `url` is where the other servers reach this one, to pass on what only
   * the writer can answer. It is passed on with the caller's credential, and only to an address
   * that `peers` holds. With `false`, the servers of the index no longer do this once this one, as
   * a follower, has taken the index over.
   */
  takeOver?:
    | {
        url?: string;
        peers?: string[];
      }
    | false;
  /** Told once a server that followed the copy writes it. */
  onWriting?: () => void;
  /**
   * Told when this server cannot go on and must be started again: the copy can no longer be
   * followed, as after a reset, or another server took it over from this one (`conflict`).
   */
  onFollowEnd?: (error: unknown) => void;
}
```

### TokenOptions

```ts
interface TokenOptions {
  /** The `secret` of a signing key: an Ed25519 private key as PKCS #8 PEM. */
  privateKey: string;
  /** The `keyId` of the signing key's entry on the server. */
  keyId: string;
  /** When the token ends, in Unix seconds. */
  expiresAt: number;
  /** The collections it may read; every collection of the signing key when absent. */
  collections?: string[];
  /** Terms every document it reads must match, besides the signing key's own. */
  filter?: FilterTerm[];
  /** An opaque user id, which the server logs. */
  sub?: string;
  /** An id for the token, which the server logs. */
  jti?: string;
}
```
