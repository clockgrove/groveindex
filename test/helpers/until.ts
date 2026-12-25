import { setTimeout as sleep } from "node:timers/promises";

/** Resolves once `done` says so, and fails when that takes longer than anything here should. */
export async function until(done: () => Promise<boolean>, limitMs = 60_000): Promise<void> {
  const end = performance.now() + limitMs;
  while (!(await done())) {
    if (performance.now() > end) throw new Error(`Not done after ${limitMs} ms.`);
    await sleep(10);
  }
}

/** What `work` answers, or a failure that names `what` when it takes longer than `limitMs`. */
export async function within<T>(work: Promise<T>, what: string, limitMs = 60_000): Promise<T> {
  const over = new AbortController();
  const late = sleep(limitMs, undefined, { signal: over.signal }).then(() => {
    throw new Error(`${what}: not after ${limitMs} ms.`);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    over.abort();
    late.catch(() => {});
  }
}
