import { checkDeadline } from "./deadline.ts";
import type { SpaceDrift } from "./contract/status.ts";
import { cosine, type Embedder, embedderKey, hostedOf } from "./embedder.ts";
import { sha256Hex } from "./source.ts";
import type { CachedVector, Store } from "./store.ts";

/** The fixed text each hosted space embeds once, so a later re-embedding can be compared with it. */
export const CANARY_TEXT =
  "A fixed sentence embedded once in each hosted space, to tell later whether the model behind it still answers the same.";

/** The `view` under which the canary's vector is cached. */
export const CANARY_VIEW = "#canary";

/** Whether the embedder is a hosted one, that is, it carries a `hosted` descriptor. */
export const isHosted = (e: Embedder): boolean => hostedOf(e) !== undefined;

const key = () => ({ sha256: sha256Hex(CANARY_TEXT), view: CANARY_VIEW });

/** The vector stored for the space's canary, or undefined when none is. */
export async function storedCanary(
  store: Store,
  space: Embedder,
): Promise<Float32Array | undefined> {
  const [hit] = await store.cachedVectors(embedderKey(space), [key()]);
  return hit?.vec;
}

/** The extra input a hosted space needs before its first write. */
export async function pendingCanary(store: Store, space: Embedder) {
  if (!isHosted(space) || (await storedCanary(store, space))) return undefined;
  return { ...key(), modality: "text" as const, content: CANARY_TEXT };
}

/**
 * Embeds the canary in each hosted space that lacks one and stores it; never rewrites a stored one.
 * Returns how many canaries it embedded, the texts `pending()` counted for them. `kept` is given
 * each one before the next is asked for.
 */
export async function storeCanaries(
  store: Store,
  spaces: Embedder[],
  kept?: (embedder: string, vectors: CachedVector[]) => Promise<void>,
): Promise<number> {
  let embedded = 0;
  for (const space of spaces) {
    const input = await pendingCanary(store, space);
    if (!input) continue;
    const [vec] = await space.embedTexts([input.content]);
    embedded++;
    if (!vec) continue;
    const made = [{ sha256: input.sha256, view: input.view, vec }];
    await store.cacheVectors(embedderKey(space), made);
    await kept?.(embedderKey(space), made);
  }
  return embedded;
}

/** Re-embeds the canary once in each hosted space that has one and reports the cosine; writes nothing. */
export async function checkDrift(store: Store, spaces: Embedder[]): Promise<SpaceDrift[]> {
  const out: SpaceDrift[] = [];
  for (const space of spaces) {
    checkDeadline();
    if (!isHosted(space)) continue;
    const stored = await storedCanary(store, space);
    checkDeadline();
    if (!stored) {
      out.push({ space: space.id, cosine: null });
      continue;
    }
    const [fresh] = await space.embedTexts([CANARY_TEXT]);
    checkDeadline();
    out.push({ space: space.id, cosine: fresh ? cosine(stored, fresh) : null });
  }
  return out;
}
