import { checkDeadline } from "./deadline.ts";
import type { Embedder } from "./embedder.ts";
import type { ModelManifest } from "./model-manifest.ts";
import { requireDimension } from "./siglip2.ts";
import type { Transcriber } from "./transcriber.ts";

function deferred<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  let loaded = false;
  return {
    ready: () => loaded,
    async get() {
      checkDeadline();
      const result = await (pending ??= load().then(
        (model) => {
          loaded = true;
          return model;
        },
        (error) => {
          pending = undefined;
          throw error;
        },
      ));
      checkDeadline();
      return result;
    },
  };
}

export function lazyEmbedder(
  manifest: ModelManifest,
  media: "image" | "audio",
  load: () => Promise<Embedder>,
): Embedder {
  const model = deferred(load);
  return {
    id: manifest.id,
    revision: manifest.revision,
    dimension: requireDimension(manifest),
    ready: model.ready,
    async warm() {
      await model.get();
    },
    embedTexts: async (texts) => (await model.get()).embedTexts(texts),
    ...(media === "image"
      ? { embedImages: async (images: Uint8Array[]) => (await model.get()).embedImages!(images) }
      : { embedAudio: async (clips: Uint8Array[]) => (await model.get()).embedAudio!(clips) }),
  };
}

export function lazySpeech(manifest: ModelManifest, load: () => Promise<Transcriber>): Transcriber {
  const model = deferred(load);
  return {
    id: manifest.id,
    revision: manifest.revision,
    transcribe: async (audio, options) => (await model.get()).transcribe(audio, options),
    ...(manifest.id !== "parakeet-tdt-0.6b-v2" && {
      detectLanguage: async (audio: Uint8Array) => (await model.get()).detectLanguage?.(audio),
    }),
  };
}
