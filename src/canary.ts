import { cosine, type Embedder, embedderKey } from "./embedder.ts";
import { sha256Hex } from "./source.ts";
import type { Store } from "./store.ts";

/** The fixed text each hosted space embeds once, so a later re-embedding can be compared with it. */
export const CANARY_TEXT =
  "A fixed sentence embedded once in each hosted space, to tell later whether the model behind it still answers the same.";

/** The `view` under which the canary's vector is cached. */
export const CANARY_VIEW = "#canary";

/** Whether the embedder is a hosted one, that is, it carries a `hosted` descriptor. */
export const isHosted = (e: Embedder): boolean => (e as { hosted?: unknown }).hosted !== undefined;

const key = () => ({ sha256: sha256Hex(CANARY_TEXT), view: CANARY_VIEW });

/** The vector stored for the space's canary, or undefined when none is. */
export async function storedCanary(
  store: Store,
  space: Embedder,
): Promise<Float32Array | undefined> {
  const [hit] = await store.cachedVectors(embedderKey(space), [key()]);
  return hit?.vec;
}

/** Embeds the canary in each hosted space that lacks one and stores it; never rewrites a stored one. */
export async function storeCanaries(store: Store, spaces: Embedder[]): Promise<void> {
  for (const space of spaces) {
    if (!isHosted(space) || (await storedCanary(store, space))) continue;
    const [vec] = await space.embedTexts([CANARY_TEXT]);
    if (vec) await store.cacheVectors(embedderKey(space), [{ ...key(), vec }]);
  }
}

export interface SpaceDrift {
  space: string;
  /** Cosine between the stored canary and a fresh embedding of it; null when no canary is stored. */
  cosine: number | null;
}

/** Re-embeds the canary once in each hosted space that has one and reports the cosine; writes nothing. */
export async function checkDrift(store: Store, spaces: Embedder[]): Promise<SpaceDrift[]> {
  const out: SpaceDrift[] = [];
  for (const space of spaces) {
    if (!isHosted(space)) continue;
    const stored = await storedCanary(store, space);
    if (!stored) {
      out.push({ space: space.id, cosine: null });
      continue;
    }
    const [fresh] = await space.embedTexts([CANARY_TEXT]);
    out.push({ space: space.id, cosine: fresh ? cosine(stored, fresh) : null });
  }
  return out;
}
