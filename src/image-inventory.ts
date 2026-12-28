import type { ServerRun } from "./contract/status.ts";
import {
  BGE_MANIFEST,
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  RERANKER_MANIFEST,
  TEXT_MANIFEST,
} from "./model-manifest.ts";
import { speechManifests, speechModelIds } from "./speech.ts";

export function imageInventory(image?: string): ServerRun {
  if (image !== "full" && image !== "slim" && image !== "text") return {};
  const text = [TEXT_MANIFEST, RERANKER_MANIFEST];
  const models =
    image === "text"
      ? text
      : image === "slim"
        ? [BGE_MANIFEST]
        : [
            ...text,
            BGE_MANIFEST,
            MODEL_MANIFEST,
            CLAP_MANIFEST,
            ...speechModelIds.flatMap(speechManifests),
          ];
  return { image, localModels: [...new Set(models.map((m) => m.id))].sort() };
}
