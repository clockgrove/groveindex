import type { Index } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import { LocalIndex, type LocalIndexOptions } from "./local.ts";
import { RemoteIndex, type RemoteIndexOptions } from "./remote-index.ts";

export type OpenIndexOptions =
  | ({ backend: "local" } & LocalIndexOptions)
  | ({ backend: "remote" } & RemoteIndexOptions);

export async function openIndex(o: OpenIndexOptions): Promise<Index> {
  const backend = (o as { backend?: unknown }).backend;
  if (backend === "local") return LocalIndex.open(o as LocalIndexOptions);
  if (backend === "remote") return RemoteIndex.open(o as RemoteIndexOptions);
  throw new GroveIndexError("invalid_input", `Unknown index backend ${JSON.stringify(backend)}.`, {
    details: { backend },
  });
}
