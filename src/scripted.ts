import { hash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { AudioInput, AudioSamples, Transcriber, Transcript } from "./transcriber.ts";
import { viewSamples } from "./media.ts";
import { normalize, type Embedder, type EmbedderInput } from "./embedder.ts";

/** How many words are hashed before the process may answer others: a few milliseconds of work. */
const WORDS_A_TURN = 1000;

/** A unit vector for each text, as a bag of hashed words. */
async function wordVectors(texts: string[], dimension: number): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  let words = 0;
  for (const text of texts) {
    const v = new Float32Array(dimension);
    for (const [w] of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
      if (++words % WORDS_A_TURN === 0) await setImmediate();
      const h = hash("sha256", w, "buffer");
      const i = h.readUInt32BE(0) % dimension;
      const j = h.readUInt32BE(4) % dimension;
      v[i] = (v[i] as number) + 1;
      v[j] = (v[j] as number) - 1 / 2;
    }
    vectors.push(normalize(v));
  }
  return vectors;
}

const utf8 = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");

/**
 * A deterministic embedder for offline tests. Text becomes a bag of hashed words, so texts that
 * share words are close. An image is embedded through its caption: the UTF-8 text of its bytes
 * (tests pass the caption as the "image"), so an image and a text can be made to match.
 */
export class ScriptedEmbedder implements Embedder {
  readonly id = "scripted";
  readonly revision = "1";
  /** Words and a picture of the same words score near 1, unrelated ones near 0. */
  readonly match = { logitScale: Math.log(20), logitBias: -6, odds: 10 };
  readonly inputs: readonly EmbedderInput[];
  readonly dimension: number;
  readonly paid?: boolean;
  constructor(
    dimension = 768,
    options: { paid?: boolean; inputs?: readonly EmbedderInput[] } = {},
  ) {
    this.dimension = dimension;
    if (options.paid !== undefined) this.paid = options.paid;
    this.inputs = options.inputs ?? ["image", "text"];
    // A method the inputs do not name is absent, as on a real embedder that lacks it.
    for (const [input, method] of [
      ["image", "embedImages"],
      ["video", "embedVideo"],
    ] as const) {
      if (!this.inputs.includes(input)) Object.defineProperty(this, method, { value: undefined });
    }
  }

  async embedImages(images: Uint8Array[]): Promise<Float32Array[]> {
    return wordVectors(images.map(utf8), this.dimension);
  }

  async embedVideo(clips: Uint8Array[]): Promise<Float32Array[]> {
    return wordVectors(clips.map(utf8), this.dimension);
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    return wordVectors(texts, this.dimension);
  }
}

/**
 * A deterministic audio embedder for offline tests: text is embedded as in `ScriptedEmbedder`, and
 * a clip through the UTF-8 text of its bytes, so a clip and a text can be made to match.
 */
export class ScriptedAudioEmbedder implements Embedder {
  readonly id = "scripted-audio";
  readonly revision = "1";
  readonly inputs = ["audio", "text"] as const;
  readonly dimension: number;
  readonly paid?: boolean;
  constructor(dimension = 512, options: { paid?: boolean } = {}) {
    this.dimension = dimension;
    if (options.paid !== undefined) this.paid = options.paid;
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    return wordVectors(texts, this.dimension);
  }

  async embedAudio(clips: Uint8Array[]): Promise<Float32Array[]> {
    return wordVectors(await Promise.all(clips.map(heardText)), this.dimension);
  }
}

/**
 * A deterministic transcriber for offline tests: each non-empty line of what the audio says is one
 * segment, from the start of the piece it is first heard in, `segmentS` seconds after the line before it there.
 */
export class ScriptedTranscriber implements Transcriber {
  readonly id = "scripted-transcriber";
  readonly revision = "2";
  readonly paid = false;
  readonly leavesMachine = false;
  private readonly segmentS: number;
  constructor(options: { segmentS?: number } = {}) {
    this.segmentS = options.segmentS ?? 5;
  }

  /** The `xx` of a `[lang:xx]` marker in what the audio says; the marker stays in the segment text. */
  async detectLanguage(audio: AudioInput): Promise<string | undefined> {
    let text = "";
    for await (const piece of piecesOf(audio)) text += heardSamples(piece.samples);
    return /\[lang:([^[\]\s]+)\]/.exec(text)?.[1];
  }

  async transcribe(audio: AudioInput): Promise<Transcript> {
    const segments: Transcript["segments"] = [];
    let audioS = 0;
    // A line that runs on into the next piece is one line, as a word is to a real transcriber.
    let open: { startS: number; text: string } | undefined;
    let endS = 0;
    const close = () => {
      const text = open?.text.trim();
      if (open && text)
        segments.push({ startS: open.startS, endS: open.startS + this.segmentS, text });
      open = undefined;
    };
    for await (const { samples, sampleRate, startS = 0 } of piecesOf(audio)) {
      if (Math.abs(startS - endS) > 1 / sampleRate || open?.text === "") close();
      const [first = "", ...rest] = heardSamples(samples).split("\n");
      const runsOn = open !== undefined && first !== "";
      open ??= { startS, text: "" };
      open.text += first;
      rest.forEach((line, i) => {
        close();
        open = { startS: startS + (i + (runsOn ? 0 : 1)) * this.segmentS, text: line };
      });
      endS = startS + samples.length / sampleRate;
      audioS += samples.length / sampleRate;
    }
    close();
    return { segments, audioS, warnings: [] };
  }
}

async function* piecesOf(audio: AudioInput): AsyncIterable<AudioSamples> {
  if ("samples" in audio) yield audio;
  else yield* audio;
}

/** What the scripted classes hear in samples: character codes (sample = code / 256). */
function heardSamples(samples: Float32Array): string {
  let text = "";
  for (const sample of samples) {
    const code = Math.round(sample * 256);
    if (code > 0) text += String.fromCharCode(code);
  }
  return text;
}

/** What the scripted classes hear in a clip: a WAV's samples as text, anything else as UTF-8. */
export async function heardText(clip: Uint8Array): Promise<string> {
  return viewSamples(clip).then(
    ({ samples }) => heardSamples(samples),
    () => Buffer.from(clip).toString("utf8"),
  );
}
