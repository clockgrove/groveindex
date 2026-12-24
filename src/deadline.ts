import { AsyncLocalStorage } from "node:async_hooks";
import { GroveIndexError } from "./errors.ts";

export interface ReadOptions {
  deadlineMs?: number;
  signal?: AbortSignal;
}

// Query models and hosted clients are shared. Keep cancellation scoped to the calling read.
const reads = new AsyncLocalStorage<{ end: number; signal: AbortSignal; whole?: true }>();
const expired = () => new GroveIndexError("deadline_exceeded", "The read deadline expired.");

export function checkDeadline(): void {
  const read = reads.getStore();
  if (read && (read.signal.aborted || performance.now() >= read.end)) throw expired();
}

// A local write batch cannot roll back once it starts replacing searchable rows.
export function publishChanges(write: () => Promise<void>): Promise<void> {
  checkDeadline();
  return reads.exit(write);
}

/** Runs what a write that is through has left to do. A caller that stopped waiting does not stop it. */
export function finishChanges(write: () => Promise<void>): Promise<void> {
  return reads.exit(write);
}

export function readOptions(): ReadOptions {
  checkDeadline();
  const read = reads.getStore();
  if (!read) return {};
  const { end, signal } = read;
  return Number.isFinite(end)
    ? { signal, deadlineMs: Math.max(0, Math.ceil(end - performance.now())) }
    : { signal };
}

export function readFetch(adapter?: typeof fetch): typeof fetch {
  return (input, init) => {
    const request = adapter ?? globalThis.fetch;
    const { signal } = readOptions();
    if (!signal) return request(input, init);
    const existing = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return request(input, {
      ...init,
      signal: existing ? AbortSignal.any([existing, signal]) : signal,
    });
  };
}

/** The signal that ends the running call, if one can. */
export const endSignal = (): AbortSignal | undefined => reads.getStore()?.signal;

/**
 * Runs a call that `signal` can end: its waits and its work outside end then, and what it writes is
 * written whole or not at all. Answers once the call has ended, not when it is told to.
 */
export function endedBy<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  const parent = reads.getStore();
  return reads.run(
    {
      end: parent?.end ?? Number.POSITIVE_INFINITY,
      signal: parent ? AbortSignal.any([parent.signal, signal]) : signal,
      ...((parent?.whole ?? !parent) && { whole: true }),
    },
    call,
  );
}

/** Runs a call that must not be cut short, unless a caller of it gave a deadline or a signal. */
export function uncut<T>(call: () => Promise<T>): Promise<T> {
  return reads.getStore()?.whole ? reads.exit(call) : call();
}

/** Work outside the index, such as a model's: the running call does not wait for it once it is ended. */
export async function outside<T>(work: () => Promise<T>): Promise<T> {
  const signal = endSignal();
  if (!signal) return work();
  checkDeadline();
  const ended = Promise.withResolvers<never>();
  const end = () => ended.reject(expired());
  signal.addEventListener("abort", end, { once: true });
  try {
    return await Promise.race([work(), ended.promise]);
  } finally {
    signal.removeEventListener("abort", end);
  }
}

const views = new AsyncLocalStorage<number>();

/**
 * When the running read began, by `performance.now()`. What it has learnt of a store since then it
 * need not ask again: it sees every write committed before it began.
 */
export const readStart = (): number | undefined => views.getStore();

/** Runs one read, whose deadline and view of the store are those of the read around it, if any. */
export function withDeadline<T>(
  options: ReadOptions | undefined,
  work: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  return views.run(readStart() ?? performance.now(), () => deadlined(options, work));
}

async function deadlined<T>(
  options: ReadOptions | undefined,
  work: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  checkDeadline();
  const parent = reads.getStore();
  const { deadlineMs, signal: requested } = options ?? {};
  const signal =
    parent && requested && requested !== parent.signal
      ? AbortSignal.any([parent.signal, requested])
      : (requested ?? parent?.signal);
  if (deadlineMs !== undefined && (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0)) {
    throw new GroveIndexError("invalid_input", "deadlineMs must be a nonnegative integer.");
  }
  if (signal?.aborted || deadlineMs === 0) throw expired();
  if (!signal && deadlineMs === undefined) return work();
  const end = Math.min(parent?.end ?? Infinity, performance.now() + (deadlineMs ?? Infinity));
  const controller = new AbortController();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    const error = expired();
    stopped.reject(error);
    controller.abort(error);
  };
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    const remaining = end - performance.now();
    if (remaining <= 0) cancel();
    else timer = setTimeout(schedule, Math.min(Math.ceil(remaining), 2_147_483_647));
  };
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    return await reads.run({ end, signal: controller.signal }, async () => {
      try {
        const result = Promise.resolve().then(() => {
          checkDeadline();
          return work(controller.signal);
        });
        const race = Promise.race([stopped.promise, result]);
        if (Number.isFinite(end)) schedule();
        return await race;
      } finally {
        checkDeadline();
      }
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
