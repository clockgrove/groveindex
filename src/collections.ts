/** Lists the collections an index store holds, without writing. */
import { stat } from "node:fs/promises";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import { checkDeadline, type ReadOptions, withDeadline } from "./deadline.ts";
import { MemoryStore } from "./memory-store.ts";
import type { StoreSpec } from "./open-store.ts";
import type { BuiltFrom, EmbedderRecord, Store } from "./store.ts";

export interface CollectionInfo {
  name: string;
  /** The store's recorded embedders, shared by every collection in it; empty before the first write. */
  spaces: EmbedderRecord[];
  /** Documents the store's sources ledger records for the collection. */
  documents: number;
  builtFrom: BuiltFrom | null;
}

async function describe(store: Store): Promise<CollectionInfo[]> {
  checkDeadline();
  const records = await store.collections();
  if (records.length === 0) return [];
  checkDeadline();
  const spaces = await store.embedders();
  return records.map((r) => ({
    name: r.name,
    spaces: spaces.map((s) => ({ ...s })),
    documents: r.documents,
    builtFrom: r.builtFrom,
  }));
}

/** Every collection of the store, sorted by name. */
export function listCollections(store: StoreSpec, o?: ReadOptions): Promise<CollectionInfo[]>;
/** @internal */
export function listCollections(
  store: StoreSpec | Store,
  o?: ReadOptions & Pick<LanceStoreOptions, "platform" | "importLance">,
): Promise<CollectionInfo[]>;
export async function listCollections(
  store: StoreSpec | Store,
  o: ReadOptions & Pick<LanceStoreOptions, "platform" | "importLance"> = {},
): Promise<CollectionInfo[]> {
  return withDeadline(o, async () => {
    if ("collections" in store) return describe(store);
    if ("memory" in store) return describe(new MemoryStore());
    const { dir } = store;
    try {
      await stat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    checkDeadline();
    const lance = await LanceStore.open(dir, { embedders: [], fields: {}, ...o });
    try {
      return await describe(lance);
    } finally {
      lance.close();
    }
  });
}
