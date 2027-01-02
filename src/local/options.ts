import type { BlobSourceSettings } from "../blob-source.ts";
import type { Reranker } from "../rerank.ts";
import type { Embedder } from "../embedder.ts";
import type { SearchIndexOptions } from "../find.ts";
import type { StoreSpec } from "../open-store.ts";
import type { Source } from "../source.ts";
import type { Fields, Store } from "../store.ts";
import type { Transcriber } from "../transcriber.ts";

export interface LocalIndexOptions {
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
  next?: { embedder: Embedder; spaces?: Embedder[] };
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
  /** @internal */
  platform?: SearchIndexOptions["platform"];
  /** @internal */
  importLance?: SearchIndexOptions["importLance"];
}

/** What an index recorded of a source's document when it indexed it. */
export interface RecordedDocument {
  id: string;
  /** The source's origin, such as `folder` or `web`. */
  origin: string;
  /** The `version` the source gave it. */
  version: string;
  /** The hash of its content, as the source gave it. */
  sha256: string;
}

/** What a local index opens with inside the package, where the store may be open already. */
export type LocalOptions = Omit<LocalIndexOptions, "store"> & {
  store?: StoreSpec | Store;
  oneShot?: boolean;
  mcpReranker?: import("../auto-reranker.ts").McpReranker;
};
