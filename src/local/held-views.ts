/** Which views' vectors the index already has. */
import { checkDeadline } from "../deadline.ts";
import type { HeldViewsRequest, HeldViewsResult } from "../contract/sync.ts";
import { cacheKey, inputsOf } from "../embedder.ts";
import { VECTOR_TAG } from "../indexer.ts";
import { type IndexState, invalid } from "./state.ts";

export async function readHeldViews(
  index: IndexState,
  req: HeldViewsRequest,
): Promise<HeldViewsResult> {
  if (!req || !Array.isArray(req.views) || !req.views.every((h) => typeof h === "string")) {
    throw invalid("heldViews needs views: an array of view content hashes.");
  }
  const kind = req.kind ?? "image";
  if (kind !== "image" && kind !== "audio" && kind !== "video") {
    throw invalid(`heldViews asks after "image", "audio" or "video", not ${JSON.stringify(kind)}.`);
  }
  const hashes = [...new Set(req.views)];
  const taking = index.spaces.filter((e) => inputsOf(e).includes(kind));
  // A transcriber needs an audio view's bytes whenever its document is rewritten.
  if (taking.length === 0 || (kind === "audio" && index.o.transcriber !== undefined)) {
    return { views: [] };
  }
  let held = new Set(hashes);
  // While a reindex goes on, the bytes are needed too where its embedders lack a vector.
  const next = index.folderStore?.reindex?.forSaves() ?? [];
  for (const space of [...taking, ...next.filter((e) => inputsOf(e).includes(kind))]) {
    checkDeadline();
    const hits = await index.store.cachedVectors(
      cacheKey(index.collection, space),
      hashes.map((sha256) => ({ sha256, view: VECTOR_TAG[kind] })),
    );
    const here = new Set(hits.map((h) => h.sha256));
    held = new Set([...held].filter((h) => here.has(h)));
  }
  return { views: hashes.filter((h) => held.has(h)) };
}
