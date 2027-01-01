import { localTransformers, modelSession, SESSION_OPTIONS } from "./device.ts";
import { join, resolve } from "node:path";
import type { Embedder } from "./embedder.ts";
import { normalize } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { imagePixels } from "./hosted/media.ts";
import { inServer } from "./sandbox.ts";
import type { Fit } from "./picture.ts";
import { pictureAside } from "./picture-sandbox.ts";
import { MODEL_MANIFEST, type ModelManifest } from "./model-manifest.ts";
import { missingPiece } from "./pieces.ts";
import { exists, modelFolder } from "./setup.ts";
import { fitTokens } from "./tokens.ts";

const MAX_TEXT_TOKENS = 64;
const NEEDS_SETUP =
  "Run `gidx setup`, or call setupModel({ modelsDir }) from @clockgrove/groveindex.";

/** Throws a structured error naming `setupModel` and the baseline piece the caller loads when any model file is missing. No network call. */
export async function assertModelFiles(
  modelsDir: string,
  manifest: ModelManifest = MODEL_MANIFEST,
  piece: "siglip2" | "text" | "reranker" | "clap" | "speech" = "siglip2",
): Promise<string> {
  const dir = modelFolder(modelsDir, manifest);
  const missing: string[] = [];
  for (const f of manifest.files) if (!(await exists(join(dir, f.path)))) missing.push(f.path);
  if (missing.length > 0) {
    const fix = missingPiece(piece);
    throw new GroveIndexError(
      "model_missing",
      `The ${manifest.id} model is not installed (missing ${missing.join(", ")}). ${fix.fix}`,
      { hint: NEEDS_SETUP, details: { missing, dir, ...fix.details } },
    );
  }
  return dir;
}

/** The vector size of an embedding model's manifest; a manifest without one is not an embedder. */
export function requireDimension(manifest: ModelManifest): number {
  if (manifest.dimension === undefined) {
    throw new GroveIndexError(
      "invalid_input",
      `The ${manifest.id} manifest has no dimension, so it cannot load as an embedder.`,
    );
  }
  return manifest.dimension;
}

// Transformers.js is loaded on demand: it is large, and its types are loose across modules.
// biome-ignore lint/suspicious/noExplicitAny: Transformers.js is loaded untyped
type Tjs = Record<string, any>;

/** What a model's own files call the ways to scale. */
const RESAMPLE: Record<number, Fit["resample"]> = { 0: "nearest", 2: "bilinear", 3: "bicubic" };

/** The largest picture that is decoded here. Decoded, it takes up to four bytes a pixel. */
export const MAX_PIXELS = 100_000_000;

let decoding: Promise<unknown> = Promise.resolve();
/** Runs one after the other in this process, so that only one decoded picture is held at a time. */
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = decoding.then(work);
  decoding = next.catch(() => {});
  return next;
}

/** Refuses a picture by its header, before it is decoded, when it is too large or does not say. */
export function checkPixels(bytes: Uint8Array, image: number): void {
  const pixels = imagePixels(bytes);
  // A server also refuses one that does not say how large it is.
  if (pixels === undefined ? !inServer() : pixels <= MAX_PIXELS) return;
  throw new GroveIndexError(
    "decode_failed",
    pixels === undefined
      ? "The image's header does not say how large it is."
      : `The image has ${pixels} pixels, more than the ${MAX_PIXELS} that are decoded.`,
    { details: { image, ...(pixels !== undefined && { pixels, maximum: MAX_PIXELS }) } },
  );
}

/** The model takes about 30 MiB for each picture it is given at once. */
const IMAGES_AT_ONCE = 4;

/** SigLIP2 base patch16-224: image part fp32, text part int8, remote models off. */
export async function loadSiglip2(
  modelsDir: string,
  manifest: ModelManifest = MODEL_MANIFEST,
  options: { platform?: { platform: string; arch: string } } = {},
): Promise<Embedder> {
  assertSupportedPlatform(options.platform);
  const dimension = requireDimension(manifest);
  const name = resolve(await assertModelFiles(modelsDir, manifest, "siglip2"));
  const tjs: Tjs = await localTransformers(modelsDir);
  tjs.env.allowRemoteModels = false;
  tjs.env.allowLocalModels = true;
  tjs.env.useBrowserCache = false;
  const opts = { local_files_only: true };
  const tokenizer = await tjs.AutoTokenizer.from_pretrained(name, opts);
  const processor = await tjs.AutoProcessor.from_pretrained(name, opts);
  const { size, resample } = processor.image_processor;
  const fit = { width: size.width, height: size.height, resample: RESAMPLE[resample] ?? resample };
  const words = modelSession<Tjs[string]>(modelsDir, "siglip2", (device) =>
    tjs.SiglipTextModel.from_pretrained(name, {
      ...opts,
      device,
      session_options: SESSION_OPTIONS,
      dtype: "int8",
    }),
  );
  // Most of the model, and a search by words does without it: loaded for the first picture.
  const pictures = modelSession<Tjs[string]>(
    modelsDir,
    "siglip2",
    (device) =>
      tjs.SiglipVisionModel.from_pretrained(name, {
        ...opts,
        device,
        session_options: SESSION_OPTIONS,
        dtype: "fp32",
      }),
    undefined,
    true,
  );
  await words.ready();

  const rows = (t: { data: Float32Array; dims: number[] }): Float32Array[] => {
    const dim = t.dims[t.dims.length - 1] as number;
    const n = t.dims[0] as number;
    return Array.from({ length: n }, (_, i) => normalize(t.data.slice(i * dim, (i + 1) * dim)));
  };

  return {
    id: manifest.id,
    revision: manifest.revision,
    dimension,
    warmMedia: () => pictures.ready(),
    async embedTexts(texts) {
      const inputs = tokenizer(texts, {
        padding: "max_length",
        truncation: true,
        max_length: MAX_TEXT_TOKENS,
      });
      // Truncation drops the end token; restore it on the rows that were cut.
      const ids: BigInt64Array = inputs.input_ids.data;
      texts.forEach((text, i) => {
        const full: number[] = tokenizer.encode(text);
        if (full.length <= MAX_TEXT_TOKENS) return;
        const plain: number[] = tokenizer.encode(text, { add_special_tokens: false });
        const fitted = fitTokens(full, plain, MAX_TEXT_TOKENS);
        fitted.forEach((id, j) => {
          ids[i * MAX_TEXT_TOKENS + j] = BigInt(id);
        });
      });
      const out = await words.run((model) => model(inputs));
      return rows(out.pooler_output ?? out.text_embeds);
    },
    async embedImages(images) {
      // Each picture is decoded and scaled down before the next: decoded, it is many times its size.
      let prepared = [];
      const vectors: Float32Array[] = [];
      for (const [image, bytes] of images.entries()) {
        checkPixels(bytes, image);
        const scaled = await oneAtATime(async () => {
          const scaled = await pictureAside(bytes, fit).catch((cause: unknown) => {
            throw new GroveIndexError("decode_failed", "The image could not be decoded.", {
              details: { image },
              cause,
            });
          });
          const { width, height, data } = scaled;
          const { pixel_values } = await processor(
            new tjs.RawImage(new Uint8ClampedArray(data), width, height, 3),
          );
          return pixel_values;
        });
        prepared.push(scaled);
        if (prepared.length < IMAGES_AT_ONCE && image < images.length - 1) continue;
        const inputs = { pixel_values: tjs.cat(prepared, 0) };
        prepared = [];
        const out = await pictures.run((model) => model(inputs));
        vectors.push(...rows(out.pooler_output ?? out.image_embeds));
      }
      return vectors;
    },
  };
}
