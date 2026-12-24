import { type ClientDocument, GroveIndexClient, type GroveIndexClientOptions } from "./client.ts";
import type { BlobSource } from "./blob-source.ts";
import type { PutDocument, PutOptions } from "./contract/documents.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "./contract/jobs.ts";
import type { SyncRequest, SyncResult } from "./contract/sync.ts";
import { GroveIndexError } from "./errors.ts";
import { LocalIndex as OpenedIndex, type LocalIndexOptions } from "./local.ts";
import { readPutFile } from "./push.ts";

/** A local index's ingest jobs. */
export interface IngestJobs {
  submit(request: IngestRequest): Promise<IngestJobStatus>;
  /** As `Index.sync`, with the embedding and the removals left to the job it names. */
  sync(request: SyncRequest): Promise<SyncResult>;
  status(job: string): Promise<IngestJobStatus>;
  control(job: string, action: IngestJobAction): Promise<IngestJobStatus>;
  /** Resolves once the job is no longer running: it ended, or was paused. */
  wait(job: string, options?: { signal?: AbortSignal }): Promise<IngestJobStatus>;
  /** Ends after the document in progress; the rest stay queued for the next start. */
  stop(): Promise<void>;
}

/** An index in this process. Close it when done. */
export interface LocalIndex extends Index {
  /** Maps document ids to their paths in the index's `source`. */
  localPaths(ids: string[]): Promise<Record<string, string>>;
  /**
   * The index's ingest jobs, started once: unfinished ones continue at once. Only an index kept in
   * a folder or a bucket has them. A claim lasts `claimMs` without being extended; 60,000 when absent.
   */
  jobs(options?: { blobs?: BlobSource; claimMs?: number }): Promise<IngestJobs>;
  close(): void | Promise<void>;
}

export type OpenIndexOptions =
  ({ backend: "local" } & LocalIndexOptions) | ({ backend: "server" } & GroveIndexClientOptions);

const read = <T extends ClientDocument | PutDocument>(documents: T | T[]) =>
  Promise.all(
    [documents]
      .flat()
      .map((d) => ("url" in d || "sha256" in d ? d : readPutFile(d as PutDocument))),
  );

/** The client in Node, which reads a document's `file` before sending it. */
class FileClient extends GroveIndexClient {
  override async put(documents: ClientDocument | ClientDocument[], options?: PutOptions) {
    return super.put(await read(documents), options);
  }
  override async submit(request: IngestRequest) {
    return super.submit({ ...request, documents: await read([request.documents].flat()) });
  }
}

export function openIndex(
  options: Extract<OpenIndexOptions, { backend: "local" }>,
): Promise<LocalIndex>;
export function openIndex(options: OpenIndexOptions): Promise<Index>;
export async function openIndex(o: OpenIndexOptions): Promise<Index> {
  const backend = (o as { backend?: unknown }).backend;
  if (backend === "local") return OpenedIndex.open(o as LocalIndexOptions);
  if (backend === "server") return new FileClient(o as GroveIndexClientOptions);
  throw new GroveIndexError("invalid_input", `Unknown index backend ${JSON.stringify(backend)}.`, {
    hint: 'Use "local" or "server".',
    details: { backend },
  });
}
