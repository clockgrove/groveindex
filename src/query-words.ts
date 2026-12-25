/** The vectors of a search's words. */
import { AsyncLocalStorage } from "node:async_hooks";
import { checkDeadline, withDeadline } from "./deadline.ts";
import { type Embedder, embedderKey, paidWords } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { embedding } from "./telemetry.ts";

/** How long a search waits for a service to embed its words. Local models, which may be loading, have no limit. */
const WORDS_MS = 10_000;

const shared = new AsyncLocalStorage<Map<string, Promise<Float32Array[]>>>();

/** Runs several searches for the same words, which each space embeds once. */
export const sharingWords = <T>(work: () => Promise<T>): Promise<T> => shared.run(new Map(), work);

export function embedWords(e: Embedder, words: string, limitMs = WORDS_MS) {
  const held = shared.getStore();
  const key = `${embedderKey(e)}\0${words}`;
  let vectors = held?.get(key);
  if (!vectors) {
    vectors = embedding("text", [{}], () => asked(e, words, limitMs));
    held?.set(key, vectors);
  }
  return vectors;
}

async function asked(e: Embedder, words: string, limitMs: number): Promise<Float32Array[]> {
  const embed = async () => e.embedQueries?.([words]) ?? e.embedTexts([words]);
  if (!paidWords(e)) return embed();
  try {
    return await withDeadline({ deadlineMs: limitMs }, embed);
  } catch (error) {
    // The caller's own deadline stays what it is.
    checkDeadline();
    if (!(error instanceof GroveIndexError) || error.code !== "deadline_exceeded") throw error;
    // Not a code that a client sends again by itself: each request can be billed.
    throw new GroveIndexError(
      "remote_failed",
      `${e.id} did not embed the search's words within ${limitMs / 1000} seconds.`,
      {
        details: { space: e.id, timeoutMs: limitMs },
        hint: 'Search again, or leave the space out with embedQuery: false or mode: "keyword".',
      },
    );
  }
}
