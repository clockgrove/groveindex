/** Hands each answer of a hosted model to its caller as it arrives, before the next request is sent. */
import { AsyncLocalStorage } from "node:async_hooks";

type Keep = (items: readonly (string | Uint8Array)[], vectors: Float32Array[]) => Promise<void>;

const keeping = new AsyncLocalStorage<Keep>();

/** Runs work that has `keep` told of what each of its requests was answered. */
export const keepingAnswers = <T>(keep: Keep, work: () => Promise<T>): Promise<T> =>
  keeping.run(keep, work);

/** What a hosted embedder calls once a request is answered. */
export const answered: Keep = async (items, vectors) => keeping.getStore()?.(items, vectors);
