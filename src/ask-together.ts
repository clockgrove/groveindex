/** Sends the texts of several documents to a hosted model in as few requests as it takes. */
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import type { TextRequests } from "./hosted/embedder.ts";
import { embedding } from "./telemetry.ts";

/** A text to embed, and the numbers of the documents that have it. */
export interface AskedText {
  sha256: string;
  view: string;
  content: string;
  seqs: number[];
}

/** What the caller does with the answers. */
export interface Answers {
  /** Those of these documents that are still to be made: nothing is spent on another one. */
  live(seqs: number[]): Set<number>;
  /** Whether to send nothing more. What has no answer by then is told of nowhere. */
  stopped(): boolean;
  /** Keeps what one request answered. Nothing more is sent by the same worker until it has. */
  keep(texts: AskedText[], vectors: Float32Array[]): Promise<void>;
  /** Whether a failure is the service's or this program's, so that another request would meet it too. */
  general(error: unknown): boolean;
  /** Whether one of these documents has failed for good once this try has. */
  last(seqs: number[]): boolean;
  /** Told of the documents whose text has no vector, and why. */
  failed(seqs: number[], error: unknown): void;
}

/** Whether the service refused what a request held, which may be one text of it or their sum. */
function refused(error: unknown): boolean {
  if (!(error instanceof GroveIndexError)) return false;
  if (error.code === "invalid_input") return true;
  const { status } = error.details;
  return error.code === "remote_failed" && [400, 413, 422].includes(status as number);
}

/**
 * Embeds the texts request by request. A refused request is sent again in halves, until a text that
 * is refused is alone. So is one that fails for another reason on the last try of a document, which
 * then fails for no text but its own. After a failure that is no text's, or an answer that could not be kept,
 * nothing more is sent, and every document that lacks an answer has that error.
 */
export async function askTogether(
  space: Embedder,
  { atOnce, first }: TextRequests,
  texts: AskedText[],
  o: Answers,
): Promise<void> {
  let left = texts;
  let halted: { error: unknown } | undefined;
  const fail = (some: AskedText[], error: unknown) =>
    o.failed([...new Set(some.flatMap(({ seqs }) => seqs))], error);
  const halt = (some: AskedText[], error: unknown) => {
    halted = { error };
    fail([...some, ...left], error);
    left = [];
  };

  const ask = async (batch: AskedText[]): Promise<void> => {
    if (halted) return fail(batch, halted.error);
    if (o.stopped()) return;
    let vectors: Float32Array[];
    try {
      vectors = await embedding(
        "text",
        batch.map(() => ({})),
        () => space.embedTexts(batch.map(({ content }) => content)),
      );
    } catch (error) {
      if (o.stopped()) return;
      if (o.general(error)) return halt(batch, error);
      const apart = refused(error) || o.last(batch.flatMap(({ seqs }) => seqs));
      if (batch.length === 1 || !apart) return fail(batch, error);
      const half = Math.ceil(batch.length / 2);
      await ask(batch.slice(0, half));
      return ask(batch.slice(half));
    }
    try {
      await o.keep(batch, vectors);
    } catch (error) {
      halt(batch, error);
    }
  };

  function* contents() {
    for (const { content } of left) yield content;
  }
  const worker = async () => {
    while (left.length && !o.stopped()) {
      const live = o.live([...new Set(left.flatMap(({ seqs }) => seqs))]);
      left = left.filter(({ seqs }) => seqs.some((seq) => live.has(seq)));
      const batch = left.splice(0, first(contents()));
      if (batch.length) await ask(batch);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, texts.length) }, worker));
}
