/** How much memory the process may use, and the limits set from it by default. */
import os from "node:os";

/** The bytes of memory this process may use: its cgroup's limit, or the machine's memory when that is lower or no limit is set. */
export function reportedMemory(): number | undefined {
  try {
    const constrained = process.constrainedMemory();
    const total = os.totalmem();
    const bytes = constrained > 0 ? Math.min(constrained, total) : total;
    return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Size defaults for a 1 GiB server if the system cannot report memory. */
export function processMemory(): number {
  return reportedMemory() ?? 2 ** 30;
}

/** The bytes LanceDB's caches may hold by default: a quarter of `memory`. */
export const defaultCacheLimit = (memory = processMemory()): number => Math.floor(memory / 4);

/** The bytes of request bodies the server holds at once by default: an eighth of `memory`. */
export const defaultBodyBudget = (memory = processMemory()): number => Math.floor(memory / 8);

/**
 * The most bytes a server takes for one document: a 64th of `memory`, up to 256 MiB. Reading a large
 * text takes about ten times its size, beside the caches and the server itself.
 */
export const defaultDocumentLimit = (memory = processMemory()): number =>
  Math.min(256 * 1024 * 1024, Math.floor(memory / 64));
