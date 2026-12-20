import type { HostedDescriptor } from "./hosted/embedder.ts";

/** What an embedder takes in. */
export type EmbedderInput = "image" | "text" | "audio" | "video";

/** An embedder turns images, text, audio and video into vectors of one space. */
export interface Embedder {
  /** Stable name, e.g. `siglip2-base`. */
  readonly id: string;
  /** The pinned revision of the weights (a commit), or a version for scripted embedders. */
  readonly revision: string;
  readonly dimension: number;
  /** True when each embedding call costs money (a hosted embedder); near matches then embed nothing about the request. */
  readonly paid?: boolean;
  /** What the embedder takes; when absent, the inputs whose methods it has. */
  readonly inputs?: readonly EmbedderInput[];
  /** Each image is encoded file bytes (any format the decoder reads). Returns unit vectors. */
  embedImages?(images: Uint8Array[]): Promise<Float32Array[]>;
  /** Returns unit vectors. */
  embedTexts(texts: string[]): Promise<Float32Array[]>;
  /** Each clip is encoded audio bytes. Returns unit vectors. */
  embedAudio?(clips: Uint8Array[]): Promise<Float32Array[]>;
  /** Each clip is encoded video bytes. Returns unit vectors. */
  embedVideo?(clips: Uint8Array[]): Promise<Float32Array[]>;
}

/** The inputs an embedder takes: its `inputs`, else those its methods provide, in the order image, text, audio, video. */
export function inputsOf(e: Embedder): EmbedderInput[] {
  if (e.inputs) return [...e.inputs];
  const out: EmbedderInput[] = [];
  if (e.embedImages) out.push("image");
  out.push("text");
  if (e.embedAudio) out.push("audio");
  if (e.embedVideo) out.push("video");
  return out;
}

/** Normalise to unit length in place-safe fashion (zero vectors stay zero). */
export function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  return n === 0 ? v : v.map((x) => x / n);
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let d = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    d += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : d / Math.sqrt(na * nb);
}

/** The key a space is stored and cached under: its id and revision. */
export const embedderKey = (e: Embedder): string => `${e.id}@${e.revision}`;

/** The `hosted` descriptor a hosted embedder carries; undefined for any other embedder. */
export const hostedOf = (e: Embedder): HostedDescriptor | undefined =>
  (e as { hosted?: HostedDescriptor }).hosted;
