import type { Index } from "./contract/index-interface.ts";
import type { SyncDocument, SyncView } from "./contract/sync.ts";

export const mediaKinds = ["image", "audio", "video"] as const;
type MediaKind = (typeof mediaKinds)[number];

/** A hash held for one input does not supply a vector for another. */
export async function heldByKind(
  index: Index,
  documents: SyncDocument[],
  include: (view: SyncView, kind: MediaKind) => boolean,
) {
  const held = { image: new Set<string>(), audio: new Set<string>(), video: new Set<string>() };
  for (const kind of mediaKinds) {
    const hashes = new Set<string>();
    for (const document of documents) {
      for (const view of document.content?.views ?? []) {
        if (include(view, kind)) hashes.add(view.sha256);
      }
    }
    if (hashes.size > 0)
      held[kind] = new Set((await index.heldViews({ views: [...hashes], kind })).views);
  }
  return held;
}
