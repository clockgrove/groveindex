import { localTransformers, modelSession, SESSION_OPTIONS } from "./device.ts";
import { resolve } from "node:path";
import { viewSamples, WINDOW_S } from "./media.ts";
import type { Embedder } from "./embedder.ts";
import { normalize } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { CLAP_MANIFEST, type ModelManifest } from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { assertModelFiles, requireDimension } from "./siglip2.ts";

// biome-ignore lint/suspicious/noExplicitAny: Transformers.js is loaded untyped
type Tjs = Record<string, any>;

/** CLAP: audio part fp32 by default or q8 with `audioDtype`, text part int8, remote models off. */
export async function loadClap(
  modelsDir: string,
  manifest: ModelManifest = CLAP_MANIFEST,
  options: { platform?: { platform: string; arch: string }; audioDtype?: "fp32" | "q8" } = {},
): Promise<Embedder> {
  assertSupportedPlatform(options.platform);
  const dimension = requireDimension(manifest);
  const name = resolve(await assertModelFiles(modelsDir, manifest, "clap"));
  const tjs: Tjs = await localTransformers(modelsDir);
  tjs.env.allowRemoteModels = false;
  tjs.env.allowLocalModels = true;
  tjs.env.useBrowserCache = false;
  const opts = { local_files_only: true };
  const tokenizer = await tjs.AutoTokenizer.from_pretrained(name, opts);
  const processor = await tjs.AutoProcessor.from_pretrained(name, opts);
  const words = modelSession<Tjs[string]>(modelsDir, "clap", (device) =>
    tjs.ClapTextModelWithProjection.from_pretrained(name, {
      ...opts,
      device,
      session_options: SESSION_OPTIONS,
      dtype: "q8",
    }),
  );
  // Most of the model, and a search by words does without it: loaded for the first sound.
  const sounds = modelSession<Tjs[string]>(
    modelsDir,
    "clap",
    (device) =>
      tjs.ClapAudioModelWithProjection.from_pretrained(name, {
        ...opts,
        device,
        session_options: SESSION_OPTIONS,
        dtype: options.audioDtype ?? "fp32",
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
    inputs: ["text", "audio"],
    warmMedia: () => sounds.ready(),
    async embedTexts(texts) {
      const inputs = tokenizer(texts, { padding: true, truncation: true });
      const out = await words.run((model) => model(inputs));
      return rows(out.text_embeds);
    },
    async embedAudio(clips) {
      const out: Float32Array[] = [];
      for (const bytes of clips) {
        // The model hears this much. Of more, its processor would take a random part each time.
        const { samples } = await viewSamples(bytes, WINDOW_S);
        const inputs = await processor(samples);
        const res = await sounds.run((model) => model(inputs));
        out.push(...rows(res.audio_embeds));
      }
      return out;
    },
  };
}
