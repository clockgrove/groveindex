/** Shares this machine's processors among the runs of the local models. */
import { AsyncLocalStorage } from "node:async_hooks";
import { availableParallelism } from "node:os";
import { endSignal, readStart } from "./deadline.ts";

interface Waiting {
  slots: number;
  save: boolean;
  /** When the search it belongs to began, or when it asked. */
  since: number;
  start(): void;
}

const saves = new AsyncLocalStorage<true>();

/** Runs work of a save that a caller waits for: its model runs go ahead of those of searches and jobs. */
export const asSave = <T>(work: () => Promise<T>): Promise<T> => saves.run(true, work);

/**
 * `all` slots, of which each run takes as many as it has threads. A caller's save goes ahead of
 * what waits, and after one such turn a search or a job goes next, the search that began first
 * before the others. Whoever has slots waits for nothing else, so they always come back.
 */
export function gate(all: number) {
  let free = all;
  let afterSave = false;
  const waiting: Waiting[] = [];
  const next = (): Waiting | undefined => {
    const others = waiting.filter(({ save }) => !save);
    const save = waiting.find(({ save }) => save);
    if (save && !(afterSave && others.length)) return save;
    return others.reduce<Waiting | undefined>(
      (first, one) => (first && first.since <= one.since ? first : one),
      undefined,
    );
  };
  const advance = () => {
    // One that needs more slots than are free keeps its place: nothing smaller passes it.
    for (let turn = next(); turn && turn.slots <= free; turn = next()) {
      waiting.splice(waiting.indexOf(turn), 1);
      free -= turn.slots;
      afterSave = turn.save;
      turn.start();
    }
  };
  return async <T>(threads: number, run: () => T | Promise<T>): Promise<T> => {
    const slots = Math.min(threads, all);
    const signal = endSignal();
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let state: "waiting" | "running" | "over" = "waiting";
    const turn: Waiting = {
      slots,
      save: saves.getStore() === true,
      since: readStart() ?? performance.now(),
      start() {
        state = "running";
        resolve();
      },
    };
    const end = () => {
      if (state === "waiting") waiting.splice(waiting.indexOf(turn), 1);
      else if (state === "running") free += slots;
      state = "over";
      advance();
    };
    // A run cannot be cut short. When its caller leaves, others go on beside what is left of it.
    const left = () => {
      reject(signal!.reason);
      end();
    };
    signal?.addEventListener("abort", left, { once: true });
    waiting.push(turn);
    advance();
    try {
      await promise;
      return await run();
    } finally {
      signal?.removeEventListener("abort", left);
      end();
    }
  };
}

/** The processors this process may use, for every local model on them. */
export const processors = gate(availableParallelism());
