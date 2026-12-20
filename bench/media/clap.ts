import type { ModelManifest } from "../../src/model-manifest.ts";
import htsatJson from "./clap-htsat-unfused.json" with { type: "json" };
import largerJson from "./clap-larger-general.json" with { type: "json" };

export const CLAP_VARIANTS: Record<"htsat-unfused" | "larger-general", ModelManifest> = {
  "htsat-unfused": htsatJson,
  "larger-general": largerJson,
};

export type ClapVariant = keyof typeof CLAP_VARIANTS;

export const CLAP_DTYPES = ["fp32", "q8"] as const;

export type ClapDtype = (typeof CLAP_DTYPES)[number];
