import { type ClientDocument, GroveIndexClient, type GroveIndexClientOptions } from "./client.ts";
import type { Index, IngestRequest, PutDocument, PutOptions } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import { LocalIndex, type LocalIndexOptions } from "./local.ts";
import { readPutFile } from "./push.ts";

export type OpenIndexOptions =
  | ({ backend: "local" } & LocalIndexOptions)
  | ({ backend: "server" } & GroveIndexClientOptions);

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

export async function openIndex(o: OpenIndexOptions): Promise<Index> {
  const backend = (o as { backend?: unknown }).backend;
  if (backend === "local") return LocalIndex.open(o as LocalIndexOptions);
  if (backend === "server") return new FileClient(o as GroveIndexClientOptions);
  throw new GroveIndexError("invalid_input", `Unknown index backend ${JSON.stringify(backend)}.`, {
    hint: 'Use "local" or "server".',
    details: { backend },
  });
}
