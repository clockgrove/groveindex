import type { ReadOptions } from "../deadline.ts";
import type { Providers } from "../device.ts";
import type { LocalEndpoint } from "../embedder.ts";
import type { Retention } from "../hosted/route.ts";
import type { IndexFormat } from "../index-format.ts";
import type { RemovalStatus } from "../removal.ts";
import type { BuiltFrom } from "../store.ts";
import type { BackupStatus, Restored } from "./backup.ts";
import type { BaselineReadiness } from "./baseline.ts";
import type { CaptureService, ConversionStatus } from "./conversion.ts";
import type { EmbedderIdentity } from "./description.ts";
import type { ReindexStatus } from "./reindex.ts";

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

export interface ServerRun {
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

export interface IndexStatus {
  /** Committed documents searchable by words alone. Absent when none. */
  pendingVectors?: number;
  shared?: { pid: number };
  /** The persistent store's format and last writer, once initialized. */
  format?: IndexFormat;
  collection: string;
  backend: string;
  removeSecrets?: boolean;
  embedder: EmbedderIdentity;
  /** The endpoint that made the stored text vectors. */
  localEndpoint?: LocalEndpoint & { dimension: number };
  recordedEmbedder: { id: string; revision: string; dimension: number } | null;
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
    error?: { code: string; message: string };
    /** The last time the index went back to a snapshot, and what is not in it since. */
    restored?: Restored;
  };
  /** The index's snapshots, on the server that takes them. */
  backup?: BackupStatus;
  /**
   * Waiting documents that a later release queued in a format this one does not read, and those
   * formats. They stay waiting until a release that reads them runs on the index.
   */
  newerWork?: { documents: number; formats: number[] };
  /**
   * Set once a server has found a file of a table missing or unreadable: the table, and what to do.
   * A server whose saves wait for the copy repairs the index itself, and has this only until then
   * or when the copy is damaged too.
   */
  damaged?: { table: string; hint: string };
  /**
   * Set when the disk of an index folder is almost full, with its free bytes. Make room: with
   * still fewer, saves fail with `disk_full`.
   */
  disk?: { freeBytes: number; low: boolean };
  /** A change of embedders that is being built, or that `finish` has not ended yet. */
  reindex?: ReindexStatus;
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
  /** Whether the optional CUDA files are installed in this models folder. */
  cuda?: boolean;
  /** Whether CUDA can run pictures and sounds on this machine. */
  cudaMedia?: boolean;
  /** Live MCP choice, or the last MCP observation in CLI status. */
  reranker?: { name: string; reason?: string };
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
