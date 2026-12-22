/** Lists the collections an index store holds, for any store `openStore` can open, without writing. */
import { stat } from "node:fs/promises";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import { checkDeadline, type ReadOptions, withDeadline } from "./deadline.ts";
import { MemoryStore } from "./memory-store.ts";
import { storeLocation, type StoreSpec } from "./open-store.ts";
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

/** Every collection of the store, sorted by name. A URL the store cannot open fails as `openStore` does. */
export async function listCollections(
  store: StoreSpec | Store,
  o: ReadOptions & {
    /** @internal */
    platform?: LanceStoreOptions["platform"];
    /** @internal */
    importLance?: LanceStoreOptions["importLance"];
  } = {},
): Promise<CollectionInfo[]> {
  return withDeadline(o, async () => {
    if ("collections" in store) return describe(store);
    if ("memory" in store) return describe(new MemoryStore());
    const { dir, ...place } = storeLocation(store);
    if (
      !place.remote &&
      !(await stat(dir).then(
        () => true,
        () => false,
      ))
    )
      return [];
    checkDeadline();
    const lance = await LanceStore.open(dir, { embedders: [], fields: {}, ...o, ...place });
    try {
      return await describe(lance);
    } finally {
      lance.close();
    }
  });
}
