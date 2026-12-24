/**
 * The lock files of one index folder, held by the operating system: a program that is killed frees
 * its lock at once, and one that is paused keeps it. Each is an empty SQLite database, beside the
 * ledger and apart from it, so no ledger transaction is open while a lock is held.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexError } from "./errors.ts";

/** One for a step, one for upkeep, one for publishing. */
export type LockName = "step" | "upkeep" | "publish";

export interface Held {
  release(): void;
}

const SQLITE_BUSY = 5;
/** How often a waiting program asks again. */
const ASK_MS = 15;

export const lockPath = (dir: string, name: LockName) => join(dir, `${name}.lock`);

/** Takes a lock of the folder `dir` when no program holds it. */
export function tryLock(dir: string, name: LockName): Held | undefined {
  const db = new DatabaseSync(lockPath(dir, name), { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return { release: () => db.close() };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

/**
 * Takes a lock, asking again on a timer while another program holds it, so the caller's other work
 * goes on. Fails with `store_locked` after `timeoutMs`; the caller then cancels its own waiting
 * work in the ledger.
 */
export async function lock(
  dir: string,
  name: LockName,
  { timeoutMs = 60_000 }: { timeoutMs?: number } = {},
): Promise<Held> {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const held = tryLock(dir, name);
    if (held) return held;
    if (performance.now() >= end)
      throw new GroveIndexError(
        "store_locked",
        `Another program holds the ${name} lock at ${lockPath(dir, name)}.`,
        { details: { path: lockPath(dir, name), timeoutMs } },
      );
    await sleep(ASK_MS);
  }
}
