/** Erases what removals and old versions left. */
import type { RemovalStatus } from "../removal.ts";
import { LanceStore } from "../lance-store.ts";
import { tended, type EraseOptions } from "../store.ts";
import { type IndexState, invalid } from "./state.ts";

export async function finishRemoval(
  index: IndexState,
  options: { now?: boolean } = {},
): Promise<RemovalStatus> {
  if (index.o.readOnly) throw invalid("This index is read-only and never writes.");
  const due = await index.store.eraseDue?.();
  if (!due && !options.now) return removal(index);
  // A folder's upkeep takes its own lock, beside the saves.
  const lock = index.folderStore ? { release: async () => {} } : await index.engine.acquireWriter();
  try {
    // The files of a removal are replaced first, and deleted at the next look.
    const status = await tidy(index, options);
    return options.now && !status.complete ? await tidy(index, options) : status;
  } finally {
    await lock.release();
  }
}

/** Called with the writer held. */
export async function upkeep(index: IndexState, changed: boolean, o?: EraseOptions): Promise<void> {
  if (changed) await tended(index.store);
  await tidyAfterWrite(index, o);
}

export async function tend(index: IndexState): Promise<void> {
  index.folderStore?.upkeepSoon();
}

export async function removal(index: IndexState): Promise<RemovalStatus> {
  return (await index.store.removal?.()) ?? { complete: true };
}

/**
 * The write before it stands, so what goes wrong here does not fail it: `status().removal` still
 * says that copies are left, and the next look or `finishRemoval` goes on.
 */
export async function tidyAfterWrite(index: IndexState, o?: EraseOptions): Promise<void> {
  const { folderStore } = index;
  if (!folderStore) return void (await tidy(index, o).catch(() => {}));
  // A folder's upkeep runs beside the saves. What a sync removed, and what a rebuild must erase
  // now, wait only for the lock's release.
  if (o?.now || o?.built || o?.removed) index.tidyNext = { ...index.tidyNext, ...o };
  else folderStore.upkeepSoon();
}

export async function tidyReleased(index: IndexState): Promise<void> {
  const o = index.tidyNext;
  index.tidyNext = undefined;
  if (o) await tidy(index, o).catch(() => {});
}

/** Called without the folder's step lock. */
async function tidy(index: IndexState, o: EraseOptions = {}): Promise<RemovalStatus> {
  const { store } = index;
  if (!(store instanceof LanceStore)) return { complete: true };
  return store.erase(o);
}
