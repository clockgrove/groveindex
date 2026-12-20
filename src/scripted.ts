import { createHash } from "node:crypto";
import { decodeWav, isWav } from "./audio.ts";
import { normalize, type Embedder, type EmbedderInput } from "./embedder.ts";
import type { Transcriber, TranscriptSegment } from "./transcriber.ts";

function hashedVector(seed: string, dimension: number, weight: number, into: Float32Array): void {
  const h = createHash("sha256").update(seed).digest();
  const i = h.readUInt32BE(0) % dimension;
  const j = h.readUInt32BE(4) % dimension;
  into[i] = (into[i] as number) + weight;
  into[j] = (into[j] as number) - weight / 2;
}

/**
 * A deterministic embedder for offline tests. Text becomes a bag of hashed words, so texts that
 * share words are close. An image is embedded through its caption: the UTF-8 text of its bytes
 * (tests pass the caption as the "image"), so an image and a text can be made to match.
 */
export class ScriptedEmbedder implements Embedder {
  readonly id = "scripted";
  readonly revision = "1";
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
    return images.map((b) => this.embedText(Buffer.from(b).toString("utf8")));
  }

  async embedVideo(clips: Uint8Array[]): Promise<Float32Array[]> {
    return clips.map((b) => this.embedText(Buffer.from(b).toString("utf8")));
  }

  private embedText(text: string): Float32Array {
    const v = new Float32Array(this.dimension);
    for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      hashedVector(w, this.dimension, 1, v);
    }
    return normalize(v);
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedText(t));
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

  private embedText(text: string): Float32Array {
    const v = new Float32Array(this.dimension);
    for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      hashedVector(w, this.dimension, 1, v);
    }
    return normalize(v);
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedText(t));
  }

  async embedAudio(clips: Uint8Array[]): Promise<Float32Array[]> {
    return clips.map((b) => this.embedText(heardText(b)));
  }
}

/** A deterministic transcriber for offline tests: each non-empty line of a clip's UTF-8 text is one segment. */
export class ScriptedTranscriber implements Transcriber {
  readonly id = "scripted-transcriber";
  readonly revision = "1";
  private readonly segmentS: number;
  constructor(options: { segmentS?: number } = {}) {
    this.segmentS = options.segmentS ?? 5;
  }

  /** The `xx` of a `[lang:xx]` marker in what the clip says; the marker stays in the segment text. */
  async detectLanguage(audio: Uint8Array): Promise<string | undefined> {
    return /\[lang:([^[\]\s]+)\]/.exec(heardText(audio))?.[1];
  }

  async transcribe(
    audio: Uint8Array,
    _options?: { language?: string },
  ): Promise<TranscriptSegment[]> {
    return heardText(audio)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .map((text, i) => ({
        startS: i * this.segmentS,
        endS: (i + 1) * this.segmentS,
        text,
      }));
  }
}

/** What the scripted classes hear in a clip: a WAV's samples read as character codes (sample = code / 256), anything else as UTF-8. */
export function heardText(clip: Uint8Array): string {
  if (!isWav(clip)) return Buffer.from(clip).toString("utf8");
  const { channels } = decodeWav(clip);
  const n = channels[0]?.length ?? 0;
  let text = "";
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const c of channels) sum += c[i] as number;
    const code = Math.round((sum / channels.length) * 256);
    if (code > 0) text += String.fromCharCode(code);
  }
  return text;
}
