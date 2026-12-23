<<<<<<< HEAD
import type { Admit } from "./s3-request.ts";

/** How many requests to a store a job makes at once, and how many documents it converts at once. */
export const AT_ONCE = 8;
=======
/** How many requests to a store a job makes at once. */
const AT_ONCE = 8;
>>>>>>> origin/main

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
<<<<<<< HEAD

/**
 * Runs work that takes room, `limit` bytes in all. Each piece says once in `admit` how much it takes,
 * and waits there until that fits beside the others. One that is larger than `limit` goes alone.
 */
export function roomFor(limit: number) {
  let taken = 0;
  let freed = Promise.withResolvers<void>();
  return async <T>(work: (admit: Admit) => Promise<T>): Promise<T> => {
    let mine = 0;
    try {
      return await work((bytes) => {
        // A read whose connection was lost asks again.
        if (mine) return;
        const full = () => taken > 0 && taken + bytes > limit;
        const enter = () => {
          mine = bytes;
          taken += bytes;
        };
        if (!full()) return void enter();
        return (async () => {
          while (full()) await freed.promise;
          enter();
        })();
      });
    } finally {
      taken -= mine;
      freed.resolve();
      freed = Promise.withResolvers();
    }
  };
}
=======
>>>>>>> origin/main
