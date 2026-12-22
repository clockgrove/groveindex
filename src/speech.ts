import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultSpeechModel,
  loadTranscriber,
  type SpeechModel,
  type SpeechModelId,
  speechModels,
} from "@clockgrove/groveconvert/media";
import { currentDevice, recordProvider } from "./device.ts";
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
    return await loadTranscriber({
      model: id,
      modelsDir,
      device: currentDevice(),
      onDevice: ({ component, provider }) => void recordProvider(modelsDir, component, provider),
    });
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
  const file = join(modelsDir, CHOICE_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return defaultSpeechModel;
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
      hint: `Record the speech model again with \`gidx setup\`.`,
      details: { file, reason },
      ...(cause !== undefined && { cause }),
    },
  );
