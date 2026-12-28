import { bodyKind } from "./media-type.ts";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { type Cut, cutDocument } from "./cut.ts";
import type { PassageModel } from "./passages.ts";
import { GroveIndexError } from "./errors.ts";
import { type LoadedView, sha256Hex } from "./source.ts";

export { viewAnchor } from "./cut.ts";

export function viewsOf(
  doc: CanonicalDocument,
  assetBytes: Record<string, Uint8Array> = {},
  id = "",
  model?: PassageModel,
  cut: Cut = cutDocument(doc, id, model),
): LoadedView[] {
  const views = [...cut.views];
  let m = 0;
  let k = 0;
  for (const asset of doc.assets) {
    if (bodyKind(asset.mediaType) !== "image") continue;
    const image = assetBytes[asset.id];
    if (!image && !asset.sha256) {
      throw new GroveIndexError(
        "invalid_input",
        `Asset ${asset.id} has neither bytes nor a sha256.`,
        {
          details: { id, asset: asset.id },
        },
      );
    }
    if (image && asset.sha256 && sha256Hex(image) !== asset.sha256) {
      throw new GroveIndexError(
        "invalid_input",
        `Asset ${asset.id} bytes do not match its sha256.`,
        {
          details: { id, asset: asset.id },
        },
      );
    }
    const anchor = cut.pictures[k++];
    views.push({
      view: `i${m++}`,
      kind: "image",
      ...(anchor && { anchor }),
      ...(image && { image }),
      ...(asset.sha256 && { sha256: asset.sha256 }),
    });
  }

  return views;
}
