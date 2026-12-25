/** Whether an index can be searched, and in what format it is kept. */
import { checkDeadline, type ReadOptions, withDeadline } from "../deadline.ts";
import type { IndexStatus } from "../contract/status.ts";
import { GroveIndexError } from "../errors.ts";
import { unsupportedFormat } from "../index-format.ts";
import type { IndexState } from "./state.ts";
import { textFirst } from "../embedder.ts";

export function readFormat(
  index: IndexState,
  options?: ReadOptions,
): Promise<IndexStatus["format"]> {
  return withDeadline(options, async () => {
    if (!index.store.format) throw unsupportedFormat();
    return index.store.format();
  });
}

export function warm(index: IndexState, options?: ReadOptions): Promise<Record<string, never>> {
  return withDeadline(options, async (signal) => {
    await index.store.warm?.(signal);
    for (const space of textFirst(index.spaces)) {
      checkDeadline();
      await space.warm?.();
    }
    return {};
  });
}

/** Loads what embeds pictures and sound, which `warm` leaves out. */
export async function warmMedia(index: IndexState): Promise<void> {
  for (const space of index.spaces) await space.warmMedia?.();
}

/** What keeps an index from being searched: its models, its store, or nothing. */
export function unready(
  index: IndexState,
  options?: ReadOptions,
): Promise<"models" | "store" | "restored" | undefined> {
  return withDeadline(options, async () => {
    const { keptStore } = index;
    if (keptStore?.unproven) {
      if (keptStore.damage === undefined) return "restored";
      throw new GroveIndexError(
        "store_corrupt",
        "The index was restored from its copy in the bucket and is still damaged.",
        { hint: keptStore.remedy, details: { table: keptStore.damage } },
      );
    }
    if (!index.spaces.every((space) => space.ready?.() ?? true)) return "models";
    if (!((await index.store.ready?.()) ?? false)) return "store";
    await usable(index);
    return undefined;
  });
}

export async function ready(index: IndexState, options?: ReadOptions): Promise<boolean> {
  return (await unready(index, options)) === undefined;
}

/** Fails as every search would on an index of another format, or built by other embedders. */
async function usable(index: IndexState): Promise<true> {
  await index.store.format?.();
  // Another collection of the store may have been rebuilt with other embedders.
  await index.engine.assertSameEmbedder({ sameTablesOnly: true });
  await index.engine.assertNotElsewhere();
  return true;
}
