import { withOnnx } from "./onnx.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultSpeechModel,
  loadTranscriber,
  type SpeechModel,
  type SpeechModelId,
  speechModels,
} from "@clockgrove/groveconvert/media";
import { currentDevice, prepareCuda, recordProvider } from "./device.ts";
import { GroveIndexError } from "./errors.ts";
import { mediaError } from "./media.ts";
import type { ModelManifest } from "./model-manifest.ts";
import type { Transcriber } from "./transcriber.ts";

export const speechModelIds = Object.keys(speechModels) as SpeechModelId[];

export { defaultSpeechModel, installSpeechModel } from "@clockgrove/groveconvert/media";

export function isSpeechModel(x: unknown): x is SpeechModelId {
  return typeof x === "string" && Object.hasOwn(speechModels, x);
}

function assertSpeechModel(id: string): asserts id is SpeechModelId {
  if (!isSpeechModel(id)) {
    throw new GroveIndexError("invalid_input", `Unknown speech model "${id}".`, {
      hint: `Choose one of: ${speechModelIds.join(", ")}.`,
    });
  }
}

export function speechModel(id: string): SpeechModel {
  assertSpeechModel(id);
  return speechModels[id];
}

const languageNames = new Intl.DisplayNames("en", { type: "language" });

/** Each speech model on its own line, with its languages and download size, for someone choosing one. */
export function describeSpeechModels(chosen: string): string[] {
  return Object.values(speechModels).map(({ id, bytes, languages }) => {
    const spoken =
      languages === "many"
        ? "many languages"
        : languages.map((code) => languageNames.of(code) ?? code).join(", ");
    const mark = id === chosen ? " (chosen)" : "";
    return `${id}${mark}: ${(bytes / 1e9).toFixed(1)} GB, ${spoken}`;
  });
}

/** Refuses speech in a language the transcriber does not know: its text would be wrong, and found by wrong words. */
export function unknownLanguage(transcriber: string): GroveIndexError {
  if (transcriber === "cohere-transcribe-2.0-nano") {
    return new GroveIndexError(
      "unsupported_media",
      "Nano may not know this language. For other European languages run `gidx setup --speech parakeet-tdt-0.6b-v3`. For the rest run `gidx setup --speech whisper-large-v3-turbo`, then `gidx index`.",
      { details: { reason: "language_unsupported", transcriber } },
    );
  }
  const wider = Object.values(speechModels).find((m) => m.languages === "many")?.id;
  const fix =
    isSpeechModel(transcriber) && transcriber !== wider
      ? ` Run \`gidx setup --speech ${wider}\`, then \`gidx index\`.`
      : "";
  return new GroveIndexError(
    "unsupported_media",
    `Its speech is probably not in a language ${transcriber} knows, so its words are not indexed.${fix}`,
    { details: { reason: "language_unsupported", transcriber } },
  );
}

/** The model's pinned files as manifests, one for each folder of the models folder. */
export function speechManifests(id: string): ModelManifest[] {
  const { revision, files } = speechModel(id);
  return [...Map.groupBy(files, (f) => f.folder)].map(([folder, held]) => ({
    id: folder,
    revision,
    files: held.map(({ path, sha256, bytes, urls }) => ({ path, sha256, bytes, urls })),
  }));
}

export async function loadSpeech(id: string, modelsDir: string): Promise<Transcriber> {
  assertSpeechModel(id);
  try {
    // Nano runs on CPU, but its Transformers import binds the runtime for later models too.
    const cuda = id === "parakeet-tdt-0.6b-v3" ? undefined : await prepareCuda(modelsDir);
    const transcriber = await loadTranscriber({
      model: id,
      modelsDir,
      device: cuda?.available === false ? "cpu" : currentDevice(),
      onDevice: ({ component, provider, fallback }) => {
        if (component === "whisper" && fallback && cuda?.available && cuda.source === "models")
          console.warn("whisper: could not use CUDA, falling back to CPU");
        void recordProvider(modelsDir, component, provider);
      },
    });
    // Either transcribe or detectLanguage can open the first session. Keep audio and
    // cancellation errors outside the runtime diagnostic handler.
    await withOnnx.prepare();
    return transcriber;
  } catch (error) {
    throw mediaError(error);
  }
}

const CHOICE_FILE = "speech.json";

export async function chooseSpeech(modelsDir: string, id: string): Promise<void> {
  assertSpeechModel(id);
  await mkdir(modelsDir, { recursive: true });
  await writeFile(join(modelsDir, CHOICE_FILE), `${JSON.stringify({ model: id })}\n`);
}

/**
 * The recorded choice; the default when none is recorded. A record that cannot be read or names no
 * speech model is an `invalid_input` error naming the file, never a silent default.
 */
export async function chosenSpeech(modelsDir: string): Promise<SpeechModelId> {
  return (await recordedSpeech(modelsDir)) ?? defaultSpeechModel;
}

export async function recordedSpeech(modelsDir: string): Promise<SpeechModelId | undefined> {
  const file = join(modelsDir, CHOICE_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw unusableChoice(file, (e as NodeJS.ErrnoException).code ?? String(e), e);
  }
  let model: unknown;
  try {
    model = (JSON.parse(text) as { model?: unknown } | null)?.model;
  } catch (e) {
    throw unusableChoice(file, "not JSON", e);
  }
  if (isSpeechModel(model)) return model;
  throw unusableChoice(file, "names no speech model");
}

const unusableChoice = (file: string, reason: string, cause?: unknown): GroveIndexError =>
  new GroveIndexError(
    "invalid_input",
    `The speech choice in "${file}" cannot be used (${reason}).`,
    {
      hint: `Choose one again with \`gidx setup --speech <id>\`: ${speechModelIds.join(" or ")}.`,
      details: { file, reason },
      ...(cause !== undefined && { cause }),
    },
  );
