import type { ModelManifest } from "../../src/model-manifest.ts";
import htsatJson from "./clap-htsat-unfused.json" with { type: "json" };

export const CLAP_VARIANTS: Record<"htsat-unfused", ModelManifest> = {
  "htsat-unfused": htsatJson,
};

export type ClapVariant = keyof typeof CLAP_VARIANTS;

export const CLAP_DTYPES = ["fp32", "q8"] as const;

export type ClapDtype = (typeof CLAP_DTYPES)[number];
