/** Whether an index can be searched, and in what format it is kept. */
import { checkDeadline, type ReadOptions, withDeadline } from "../deadline.ts";
import type { IndexStatus } from "../contract/status.ts";
import { unsupportedFormat } from "../index-format.ts";
import type { IndexState } from "./state.ts";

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
    for (const space of index.spaces) {
      checkDeadline();
      await space.warm?.();
    }
    return {};
  });
}

export function ready(index: IndexState, options?: ReadOptions): Promise<boolean> {
  return withDeadline(
    options,
    async () =>
      index.spaces.every((space) => space.ready?.() ?? true) &&
      ((await index.store.ready?.()) ?? false) &&
      (await usable(index)),
  );
}

/** Fails as every search would on an index of another format, or built by other embedders. */
async function usable(index: IndexState): Promise<true> {
  await index.store.format?.();
  // Another collection of the store may have been rebuilt with other embedders.
  await index.engine.assertSameEmbedder({ sameTablesOnly: true });
  await index.engine.assertNotElsewhere();
  return true;
}
