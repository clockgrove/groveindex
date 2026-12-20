import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GroveIndexError } from "./errors.ts";
import {
  MOONSHINE_MANIFEST,
  type ModelManifest,
  WHISPER_MANIFEST,
  WHISPER_TURBO_MANIFEST,
} from "./model-manifest.ts";
import { loadMoonshine } from "./moonshine.ts";
import type { Transcriber } from "./transcriber.ts";
import { loadWhisper } from "./whisper.ts";

export const SPEECH_MODELS = ["whisper-base", "whisper-large-v3-turbo", "moonshine-base"] as const;
export type SpeechModelId = (typeof SPEECH_MODELS)[number];
export const DEFAULT_SPEECH_MODEL: SpeechModelId = "whisper-base";

const MANIFESTS: Record<SpeechModelId, ModelManifest> = {
  "whisper-base": WHISPER_MANIFEST,
  "whisper-large-v3-turbo": WHISPER_TURBO_MANIFEST,
  "moonshine-base": MOONSHINE_MANIFEST,
};

export function isSpeechModel(x: unknown): x is SpeechModelId {
  return typeof x === "string" && (SPEECH_MODELS as readonly string[]).includes(x);
}

function assertSpeechModel(id: string): asserts id is SpeechModelId {
  if (!isSpeechModel(id)) {
    throw new GroveIndexError("invalid_input", `Unknown speech model "${id}".`, {
      hint: `Choose one of: ${SPEECH_MODELS.join(", ")}.`,
    });
  }
}

export function speechManifest(id: string): ModelManifest {
  assertSpeechModel(id);
  return MANIFESTS[id];
}

/** Moonshine is English-only and ignores `language`. */
export async function loadSpeech(
  id: string,
  modelsDir: string,
  options: { platform?: { platform: string; arch: string }; language?: string } = {},
): Promise<Transcriber> {
  assertSpeechModel(id);
  if (id === "moonshine-base") return loadMoonshine(modelsDir, MANIFESTS[id], options);
  return loadWhisper(modelsDir, MANIFESTS[id], options);
}

const CHOICE_FILE = "speech.json";

export async function chooseSpeech(modelsDir: string, id: string): Promise<void> {
  assertSpeechModel(id);
  await mkdir(modelsDir, { recursive: true });
  await writeFile(join(modelsDir, CHOICE_FILE), `${JSON.stringify({ model: id })}\n`);
}

/** The recorded choice; the default when none is recorded or the record is unusable. */
export async function chosenSpeech(modelsDir: string): Promise<SpeechModelId> {
  try {
    const { model } = JSON.parse(await readFile(join(modelsDir, CHOICE_FILE), "utf8"));
    if (isSpeechModel(model)) return model;
  } catch {}
  return DEFAULT_SPEECH_MODEL;
}
