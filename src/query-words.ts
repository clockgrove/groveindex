/** The vectors of a search's words and examples. */
import { AsyncLocalStorage } from "node:async_hooks";
import { checkDeadline, withDeadline } from "./deadline.ts";
import { type Embedder, embedderKey, paidWords } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { embedding, inSpace } from "./telemetry.ts";

/** How long a search waits for a service to embed its words. Local models, which may be loading, have no limit. */
const WORDS_MS = 10_000;

/** The same for an example picture or sound, which is many times larger to send and to embed. */
const EXAMPLE_MS = 30_000;

const shared = new AsyncLocalStorage<Map<string, Promise<Float32Array[]>>>();

/** Runs several searches for the same words, which each space embeds once. */
export const sharingWords = <T>(work: () => Promise<T>): Promise<T> => shared.run(new Map(), work);

export function embedWords(e: Embedder, words: string, limitMs = WORDS_MS) {
  const held = shared.getStore();
  const key = `${embedderKey(e)}\0${words}`;
  let vectors = held?.get(key);
  if (!vectors) {
    vectors = inSpace(e.id, () => embedding("text", [{}], () => asked(e, words, limitMs)));
    held?.set(key, vectors);
  }
  return vectors;
}

function asked(e: Embedder, words: string, limitMs: number): Promise<Float32Array[]> {
  const embed = async () => e.embedQueries?.([words]) ?? e.embedTexts([words]);
  if (!paidWords(e)) return embed();
  return answered(e, "the search's words", 'embedQuery: false or mode: "keyword"', limitMs, embed);
}

/** Embeds a search's example picture or sound. */
export async function embedExample(
  e: Embedder,
  kind: "image" | "audio",
  bytes: Uint8Array,
  limitMs = EXAMPLE_MS,
): Promise<Float32Array[]> {
  const embed = async () =>
    (await (kind === "image" ? e.embedImages?.([bytes]) : e.embedAudio?.([bytes]))) ?? [];
  if (!e.paid) return inSpace(e.id, embed);
  const what = kind === "image" ? "the example picture" : "the example sound";
  return inSpace(e.id, () => answered(e, what, "embedQuery: false", limitMs, embed));
}

/** What a service answers within the limit. Its request ends there, so that it holds no search. */
async function answered<T>(
  e: Embedder,
  what: string,
  without: string,
  limitMs: number,
  embed: () => Promise<T>,
): Promise<T> {
  try {
    return await withDeadline({ deadlineMs: limitMs }, embed);
  } catch (error) {
    // The caller's own deadline stays what it is.
    checkDeadline();
    if (!(error instanceof GroveIndexError) || error.code !== "deadline_exceeded") throw error;
    // Not a code that a client sends again by itself: each request can be billed.
    throw new GroveIndexError(
      "remote_failed",
      `${e.id} did not embed ${what} within ${limitMs / 1000} seconds.`,
      {
        details: { space: e.id, timeoutMs: limitMs },
        hint: `Search again, or leave the space out with ${without}.`,
      },
    );
  }
}
