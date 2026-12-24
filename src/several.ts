/** How many requests to a store a job makes at once. */
const AT_ONCE = 8;

/**
 * Does `work` for each item, some at a time, and answers in their order. After a failure nothing new
 * begins, and it throws once what had begun has ended.
 */
export async function several<T, R>(
  items: Iterable<T>,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const all = [...items];
  const done: R[] = [];
  let next = 0;
  let failed: { error: unknown } | undefined;
  const worker = async () => {
    while (next < all.length && !failed) {
      const i = next++;
      try {
        done[i] = await work(all[i]!);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, all.length) }, worker));
  if (failed) throw failed.error;
  return done;
}

/** Runs the work given to it at most `free` at once, in the order it came. */
export function slots(free: number) {
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free) free--;
    else await new Promise<void>((turn) => waiting.push(turn));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
