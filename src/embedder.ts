import type { MatchScale } from "./mix.ts";
import { inputsOf } from "./portable.ts";
import type { PassageModel } from "./passages.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST } from "./model-manifest.ts";
import type { HostedDescriptor } from "./hosted/embedder.ts";

export { inputsOf };

/** What an embedder takes in. */
export type EmbedderInput = "image" | "text" | "audio" | "video";

/** One embedding a job returned: its span of the clip in seconds (absent for a whole input such as an image) and its unit vector. */
export interface JobSegment {
  startS?: number;
  endS?: number;
  vector: Float32Array;
}

/** An embedding job's state as read once. */
export type JobEmbeddingStatus =
  | { status: "processing" }
  | { status: "ready"; segments: JobSegment[] }
  | { status: "failed"; reason: string };

/** Media embedded as jobs the vendor runs asynchronously: submit, then poll until ready or failed. */
export interface JobEmbedding {
  /** The inputs sent as jobs; the embedder's other inputs use its embed methods. */
  readonly inputs: readonly EmbedderInput[];
  /** Milliseconds between polls of a running job. */
  readonly pollIntervalMs: number;
  /** How long one sync waits for its jobs; past it the sync fails `remote_failed` and the next sync resumes them. */
  readonly timeoutMs: number;
  /** Submits one input; returns the vendor's job id. */
  submit(kind: EmbedderInput, media: Uint8Array): Promise<string>;
  /** Reads a job's state once. */
  poll(job: string): Promise<JobEmbeddingStatus>;
}

/** Public identity of an OpenAI-compatible text endpoint, without its URL path or key. */
export interface LocalEndpoint {
  host: string;
  model: string;
  local: boolean;
}

/** An embedder turns images, text, audio and video into vectors of one space. */
export interface Embedder {
  /** Load a deferred model without embedding a query. */
  warm?(): Promise<void>;
  /** Load the part of a deferred model that embeds pictures or sound, where `warm` loads only the part for words. */
  warmMedia?(): Promise<void>;
  /** Whether the model has loaded. Supplied instances default to ready. */
  ready?(): boolean;
  /** Stable name, e.g. `siglip2-base`. */
  readonly id: string;
  /** The pinned revision of the weights (a commit), or a version for scripted embedders. */
  readonly revision: string;
  readonly dimension: number;
  /** For a picture model: how its cosine similarity becomes the probability that words match a picture. Without it, pictures have no share of a words search beside text. */
  readonly match?: MatchScale;
  /** True when each embedding call costs money (a hosted embedder); near matches then embed nothing about the request. */
  readonly paid?: boolean;
  /** True when a hosted space embeds a search's words with a local copy of its model: they go nowhere and cost nothing. */
  readonly localQueries?: boolean;
  readonly localEndpoint?: LocalEndpoint;
  /** What the embedder takes; when absent, the inputs whose methods it has. */
  readonly inputs?: readonly EmbedderInput[];
  /** Each image is encoded file bytes (any format the decoder reads). Returns unit vectors. */
  embedImages?(images: Uint8Array[]): Promise<Float32Array[]>;
  /** The budget and formatting of passage inputs. */
  readonly passageModel?: PassageModel;
  /** When queries use a different prompt from indexed text. */
  embedQueries?(texts: string[]): Promise<Float32Array[]>;
  /** Returns unit vectors. */
  embedTexts(texts: string[]): Promise<Float32Array[]>;
  /** Each clip is encoded audio bytes. Returns unit vectors. */
  embedAudio?(clips: Uint8Array[]): Promise<Float32Array[]>;
  /** Each clip is encoded video bytes. Returns unit vectors. */
  embedVideo?(clips: Uint8Array[]): Promise<Float32Array[]>;
  /** Inputs embedded as asynchronous jobs, when the embedder has any; a sync records each job before it waits. */
  readonly jobs?: JobEmbedding;
}

/**
 * The media towers still encode words for media retrieval alongside a local passage encoder. Beside
 * a paid one they keep the text too, so a search that sends no query still compares meanings.
 */
export function indexedInputs(space: Embedder, spaces: Embedder[]): readonly EmbedderInput[] {
  const inputs = inputsOf(space);
  return (space.id === MODEL_MANIFEST.id || space.id === CLAP_MANIFEST.id) &&
    spaces.some((e) => e.passageModel && !e.paid)
    ? inputs.filter((input) => input !== "text")
    : inputs;
}

export const passageModelOf = (spaces: Embedder[]) =>
  spaces.find((e) => e.passageModel)?.passageModel;

/** Normalise to unit length in place-safe fashion (zero vectors stay zero). */
/** The spaces in the order their models load: that of the text first, as most searches wait for it. */
export const textFirst = (spaces: Embedder[]): Embedder[] =>
  [...spaces].sort((a, b) => Number(!a.passageModel) - Number(!b.passageModel));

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

/** Whether embedding a search's words in this space sends them to a paid service. */
export const paidWords = (e: Embedder): boolean => e.paid === true && e.localQueries !== true;

/** The key a space is stored and cached under: its id and revision. */
export const embedderKey = (e: Embedder): string => `${e.id}@${e.revision}`;

/** What the keys of a collection's cached vectors and vendor jobs begin with. */
export const cachePrefix = (tree: string): string => `/${encodeURIComponent(tree)}/`;

/** The key a collection caches a space's vectors and vendor jobs under. No other one reads them. */
export const cacheKey = (tree: string, e: Embedder): string => cachePrefix(tree) + embedderKey(e);

/** The `hosted` descriptor a hosted embedder carries; undefined for any other embedder. */
export const hostedOf = (e: Embedder): HostedDescriptor | undefined =>
  (e as { hosted?: HostedDescriptor }).hosted;
