// The index contract uses plain JSON data except for library-only cancellation signals and view reads.
import type { CollectionInfo } from "../collections.ts";
import type { ReadOptions } from "../deadline.ts";
import type { IndexFormat } from "../index-format.ts";
import type { OWN } from "../own.ts";
import type { PassageModel } from "../passages.ts";
import type { FieldValue, FilterTerm } from "../store.ts";
import type { IndexDescription } from "./description.ts";
import type {
  DocumentSelector,
  GetRequest,
  HeldDocumentsRequest,
  HeldDocumentsResult,
  ListRequest,
  ListResult,
  PatchResult,
  PutDocument,
  PutOptions,
  PutResult,
  StoredDocument,
} from "./documents.ts";
import type { Example, FindQuery, FindResult, OutliersRequest, OutliersResult } from "./find.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "./jobs.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./reindex.ts";
import type { RemoveResult, RemoveSelector } from "./removal.ts";
import type { IndexStatus, StatusOptions } from "./status.ts";
import type {
  HeldViewsRequest,
  HeldViewsResult,
  PendingResult,
  SyncRequest,
  SyncResult,
} from "./sync.ts";

/** An index from `openIndex` or `GroveIndexClient`. */
export interface Index {
  readonly [OWN]: "index";
  /** Check a persistent root before serving even configuration-only requests. Wrappers forward this check. */
  format?(options?: ReadOptions): Promise<IndexFormat | undefined>;
  /** @internal Local source preparation only. Never sent to a server. */
  readonly passageModel?: PassageModel | undefined;
  /** @internal Whether `sync` takes a view's `read` in place of its base64, as an index in the same process can. */
  readonly readsViews?: boolean;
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
  hasMedia?(request: ReadOptions & { sha256: string; filter?: FilterTerm[] }): Promise<boolean>;
  find(query: FindQuery): Promise<FindResult>;
  /** @internal Runs a shared search or returns a server-side search for examples alone on older servers. */
  findTogether?(
    indexes: Index[],
    query: FindQuery,
  ): Promise<FindResult | Index["find"] | undefined> | undefined;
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
