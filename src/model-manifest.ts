import clapJson from "./clap-manifest.json" with { type: "json" };
import manifestJson from "./model-manifest.json" with { type: "json" };
import parakeetJson from "./parakeet-manifest.json" with { type: "json" };
import sileroVadJson from "./silero-vad-manifest.json" with { type: "json" };
import rerankerJson from "./reranker-manifest.json" with { type: "json" };
import textJson from "./text-manifest.json" with { type: "json" };
import whisperJson from "./whisper-manifest.json" with { type: "json" };

export interface ModelFile {
  path: string;
  /** Lower-case hex sha256; pinned. */
  sha256: string;
  /** Size in bytes; pinned with the hash. */
  bytes: number;
}

export interface ModelManifest {
  id: string;
  repo: string;
  /** The Hugging Face commit the weights are pinned to; empty while not pinned. */
  revision: string;
  /** Vector size; absent for a model that makes text, not vectors. */
  dimension?: number;
  primaryBase: string;
  /** The release that mirrors the files; absent when one is over the 2 GiB a release file may have. */
  mirrorBase?: string;
  files: ModelFile[];
  /** Transformers.js dtype per ONNX part, such as `{ encoder_model: "fp32" }`; absent for the loader's default. */
  dtype?: Record<string, string>;
}

export const MODEL_MANIFEST: ModelManifest = manifestJson;
export const RERANKER_MANIFEST: ModelManifest = rerankerJson;
export const TEXT_MANIFEST: ModelManifest = textJson;
export const CLAP_MANIFEST: ModelManifest = clapJson;
export const WHISPER_MANIFEST: ModelManifest = whisperJson;
export const PARAKEET_MANIFEST: ModelManifest = parakeetJson;
export const SILERO_VAD_MANIFEST: ModelManifest = sileroVadJson;

export function isPinned(m: ModelManifest): boolean {
  return (
    /^[0-9a-f]{40}$/.test(m.revision) &&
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
