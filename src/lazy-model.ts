import type { speechModel } from "./speech.ts";
import type { Transcriber } from "./transcriber.ts";
import { checkDeadline } from "./deadline.ts";
import type { Embedder } from "./embedder.ts";
import type { ModelManifest } from "./model-manifest.ts";
import { requireDimension } from "./siglip2.ts";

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
    async warmMedia() {
      await (await model.get()).warmMedia?.();
    },
    embedTexts: async (texts) => (await model.get()).embedTexts(texts),
    ...(media === "image"
      ? { embedImages: async (images: Uint8Array[]) => (await model.get()).embedImages!(images) }
      : { embedAudio: async (clips: Uint8Array[]) => (await model.get()).embedAudio!(clips) }),
  };
}

/** The query half of a local text model, loaded on first use. */
export function lazyQueries(
  load: () => Promise<Pick<Required<Embedder>, "embedQueries">>,
): Pick<Required<Embedder>, "embedQueries" | "ready" | "warm"> {
  const model = deferred(load);
  return {
    ready: model.ready,
    async warm() {
      await model.get();
    },
    embedQueries: async (texts) => (await model.get()).embedQueries(texts),
  };
}

export function lazySpeech(
  model: Pick<ReturnType<typeof speechModel>, "id" | "revision">,
  load: () => Promise<Transcriber>,
): Transcriber {
  const loaded = deferred(load);
  return {
    id: model.id,
    revision: model.revision,
    paid: false,
    leavesMachine: false,
    transcribe: async (audio, options) => (await loaded.get()).transcribe(audio, options),
  };
}
