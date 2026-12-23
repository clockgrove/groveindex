/** How much memory the process may use, and the limits set from it by default. */
import { totalmem } from "node:os";

/** The bytes of memory this process may use: its cgroup's limit, or the machine's memory when that is lower or no limit is set. */
export function processMemory(): number {
  const constrained = process.constrainedMemory();
  return constrained > 0 ? Math.min(constrained, totalmem()) : totalmem();
}

/** The bytes LanceDB's caches may hold by default: a quarter of `memory`. */
export const defaultCacheLimit = (memory = processMemory()): number => Math.floor(memory / 4);

/** The bytes of request bodies the server holds at once by default: an eighth of `memory`. */
export const defaultBodyBudget = (memory = processMemory()): number => Math.floor(memory / 8);
