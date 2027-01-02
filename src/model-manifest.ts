import bgeJson from "./bge-manifest.json" with { type: "json" };
import clapJson from "./clap-manifest.json" with { type: "json" };
import gteJson from "./gte-manifest.json" with { type: "json" };
import type { MatchScale } from "./mix.ts";
import manifestJson from "./model-manifest.json" with { type: "json" };
import rerankerJson from "./reranker-manifest.json" with { type: "json" };
import textJson from "./text-manifest.json" with { type: "json" };

export interface ModelFile {
  path: string;
  /** Lower-case hex sha256; pinned. */
  sha256: string;
  /** Size in bytes; pinned with the hash. */
  bytes: number;
  /** Where it is fetched from, in order; absent for the manifest's own repository and mirror. */
  urls?: readonly string[];
}

export interface ModelManifest {
  /** The name of its folder in the models folder. */
  id: string;
  /** The Hugging Face repository; absent when each file names its own `urls`. */
  repo?: string;
  /** The Hugging Face commit the weights are pinned to; empty while not pinned. */
  revision: string;
  /** Vector size; absent for a model that makes text, not vectors. */
  dimension?: number;
  primaryBase?: string;
  /** The release that mirrors the files; absent when one is over the 2 GiB a release file may have. */
  mirrorBase?: string;
  files: ModelFile[];
  /** A picture model's match scale, as published with its weights, and the factor on its odds. */
  match?: MatchScale;
  /** Transformers.js dtype per ONNX part, such as `{ encoder_model: "fp32" }`; absent for the loader's default. */
  dtype?: Record<string, string>;
}

export const GTE_RERANKER_MANIFEST: ModelManifest = gteJson;

/** Only CUDA runs the half-precision graph reliably on a graphics card. */
export function providerManifest(manifest: ModelManifest, provider: string): ModelManifest {
  if (manifest.id !== gteJson.id) return manifest;
  const graph = provider === "cuda" ? "onnx/model_fp16.onnx" : "onnx/model.onnx";
  return {
    ...manifest,
    files: manifest.files.filter((f) => !f.path.endsWith(".onnx") || f.path === graph),
  };
}

export const MODEL_MANIFEST: ModelManifest = manifestJson;
export const RERANKER_MANIFEST: ModelManifest = rerankerJson;
export const TEXT_MANIFEST: ModelManifest = textJson;
export const CLAP_MANIFEST: ModelManifest = clapJson;
/** The weights of the hosted `cloudflare/baai/bge-base-en-v1.5`, which embed a search's words here. */
export const BGE_MANIFEST: ModelManifest = bgeJson;

export function isPinned(m: ModelManifest): boolean {
  return (
    (m.repo === undefined || /^[0-9a-f]{40}$/.test(m.revision)) &&
    m.files.length > 0 &&
    m.files.every(
      (f) => /^[0-9a-f]{64}$/.test(f.sha256) && Number.isSafeInteger(f.bytes) && f.bytes > 0,
    )
  );
}

/** Where a file lives on the Hugging Face host and on the mirror (a release's flat assets). */
export function primaryUrl(m: ModelManifest, base: string, file: ModelFile): string {
  return `${base}/${m.repo}/resolve/${m.revision}/${file.path}`;
}
export function mirrorUrl(base: string, file: ModelFile): string {
  return `${base}/${file.path.replaceAll("/", "__")}`;
}
/** Every place a file is fetched from, in order. */
export function fileUrls(m: ModelManifest, file: ModelFile): string[] {
  if (file.urls) return [...file.urls];
  return [
    ...(m.primaryBase === undefined ? [] : [primaryUrl(m, m.primaryBase, file)]),
    ...(m.mirrorBase === undefined ? [] : [mirrorUrl(m.mirrorBase, file)]),
  ];
}

/** Product rerankers take precedence over experimental candidates with the same id. */
export function localRerankerManifest(name: string) {
  if (name === GTE_RERANKER_MANIFEST.id) return GTE_RERANKER_MANIFEST;
  if (name === "bundled" || name === RERANKER_MANIFEST.id) return RERANKER_MANIFEST;
}
