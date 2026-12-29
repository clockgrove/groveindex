import type { Price, SyncRequest } from "./contract/sync.ts";
import type { Embedder } from "./embedder.ts";
import type { Changes } from "./indexer.ts";
import type { LanceStore } from "./lance-store.ts";
import type { LoadedDocument, SourceDocument } from "./source.ts";
import type { EmbedderRecord, Fields, Store } from "./store.ts";
import type { Transcriber } from "./transcriber.ts";

/** The parts of an index the jobs work with. */
export interface JobHost {
  store: LanceStore;
  collection: string;
  spaces: Embedder[];
  fields: Fields;
  removeSecrets?: boolean;
  transcriber?: Transcriber;
  language?: string;
  bodyLimit: number;
  /** Runs `work` as the index's writer, after recovering an interrupted batch. */
  writing<T>(work: () => Promise<T>): Promise<T>;
  /** Refuses an index that other embedders built, and answers the record it read. */
  assertSameEmbedder(): Promise<EmbedderRecord[]>;
  startOver(origin: string): Promise<void>;
  originOf(request: SyncRequest): string;
  checkSync(request: SyncRequest): void;
  /** Splits a listing into what the index already has, what it needs and what was sent. */
  listing(request: SyncRequest, view: Store): Promise<{ changes: Changes; needed: string[] }>;
  checkSent(request: SyncRequest, stale: SourceDocument[], store: Store): Promise<void>;
  loadSent(request: SyncRequest): { doc: SourceDocument; loaded: LoadedDocument };
  cacheSent(request: SyncRequest, store: Store): Promise<void>;
  /** Refuses a put whose audio would run a gated transcriber the caller did not name. */
  checkPut(mediaType: string | undefined, options: { transcriber?: string }): void;
  hosted: boolean;
  price(doc: SourceDocument, loaded: LoadedDocument): Promise<Price>;
}
