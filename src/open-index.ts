import { type ClientDocument, GroveIndexClient, type GroveIndexClientOptions } from "./client.ts";
import type { PutDocument, PutOptions } from "./contract/documents.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestRequest } from "./contract/jobs.ts";
import { GroveIndexError } from "./errors.ts";
import { LocalIndex as OpenedIndex, type LocalIndexOptions } from "./local.ts";
import { readPutFile } from "./push.ts";
import type { RemovalStatus } from "./removal.ts";
import type { SharedOptions } from "./shared.ts";

/** An index in this process. Close it when done. */
export interface LocalIndex extends Index {
  /** Maps document ids to their paths in the index's `source`. */
  localPaths(ids: string[]): Promise<Record<string, string>>;
  close(): void | Promise<void>;
}

export type OpenIndexOptions =
  | SharedOptions
  | ({ backend: "local" } & LocalIndexOptions)
  | ({ backend: "server" } & GroveIndexClientOptions);

const read = <T extends ClientDocument | PutDocument>(documents: T | T[]) =>
  Promise.all(
    [documents]
      .flat()
      .map((d) => ("url" in d || "sha256" in d ? d : readPutFile(d as PutDocument))),
  );

/** The client in Node, which reads a document's `file` before sending it. */
export class FileClient extends GroveIndexClient {
  override async put(documents: ClientDocument | ClientDocument[], options?: PutOptions) {
    return super.put(await read(documents), options);
  }
  override async submit(request: IngestRequest) {
    return super.submit({ ...request, documents: await read([request.documents].flat()) });
  }
}

export function openIndex(options: Extract<OpenIndexOptions, { backend: "local" }>): Promise<
  LocalIndex &
    Required<Pick<Index, "reindex" | "controlReindex">> & {
      finishRemoval(options?: { now?: boolean }): Promise<RemovalStatus>;
    }
>;
export function openIndex(
  options: Extract<OpenIndexOptions, { backend: "server" }> & { socketPath: string },
): Promise<Index & { close(): Promise<void> }>;
export function openIndex(options: SharedOptions): Promise<Index & { close(): Promise<void> }>;
export function openIndex(options: OpenIndexOptions): Promise<Index>;
export async function openIndex(o: OpenIndexOptions): Promise<Index> {
  const backend = (o as { backend?: unknown }).backend;
  if (o.backend === "shared") {
    const { sharedClient } = await import("./shared.ts");
    return sharedClient(o, FileClient);
  }
  if (backend === "local") return OpenedIndex.openFolder(o as LocalIndexOptions);
  if (backend === "server") return new FileClient(o as GroveIndexClientOptions);
  throw new GroveIndexError("invalid_input", `Unknown index backend ${JSON.stringify(backend)}.`, {
    hint: 'Use "local", "shared" or "server".',
    details: { backend },
  });
}
