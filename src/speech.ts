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
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_SPEECH_MODEL;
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
      hint: `Record one again with \`gidx setup audio --speech <${SPEECH_MODELS.join("|")}>\`.`,
      details: { file, reason },
      ...(cause !== undefined && { cause }),
    },
  );
