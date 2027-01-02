import { McpReranker } from "./auto-reranker.ts";
import type { Index } from "./contract/index-interface.ts";
import { GroveIndexError } from "./errors.ts";
import { setCacheLimit } from "./lance-store/session.ts";
import { defaultDocumentLimit } from "./memory.ts";
import type { Start } from "./shared.ts";
import type { Fields } from "./store.ts";
import { closeIndex, openSurfaceIndex, type SharedModels, type SurfaceOptions } from "./surface.ts";

/** One model set, one cache budget and one open index per collection until the process stops. */
export async function sharedCollections(
  o: SurfaceOptions,
  { settings, source }: Pick<Start, "settings" | "source">,
) {
  // Set the budget before even the first store opens its Lance session.
  setCacheLimit(settings.cacheLimit);
  const mcpReranker = source ? new McpReranker() : undefined;
  const sharedModels: SharedModels = {};
  const declarations = new Map<string, Fields>();
  const indexes: Index[] = [];
  // The first call precedes listen. The tenant serializes subsequent calls with its writes.
  async function open(
    collection: string,
    fields: Fields,
    attach?: (index: Index) => Promise<void>,
  ) {
    const previous = declarations.get(collection);
    if (previous) {
      for (const field of [...Object.keys(previous), ...Object.keys(fields)]) {
        if (previous[field] !== fields[field])
          throw new GroveIndexError(
            "invalid_input",
            `Field "${field}" differs from the declaration for collection "${collection}".`,
            { details: { field } },
          );
      }
      return;
    }
    const index = await openSurfaceIndex(
      { ...o, collection, ...(source && { folder: source.folder, index: source.index }) },
      {
        fields,
        idle: indexes.length > 0,
        sharedModels,
        mcpReranker,
        ...(!source && { store: { dir: settings.index }, bodyLimit: defaultDocumentLimit() }),
      },
    );
    try {
      await attach?.(index);
    } catch (error) {
      await closeIndex(index);
      throw error;
    }
    indexes.push(index);
    declarations.set(collection, fields);
  }
  await open(settings.collection, settings.fields ?? {});
  void mcpReranker?.start({
    ...o,
    reranker: settings.reranker === undefined ? undefined : o.reranker,
  });
  return {
    indexes,
    open,
    close: () => Promise.all([...indexes.map(closeIndex), mcpReranker?.close()]),
  };
}
