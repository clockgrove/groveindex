/**
 * The lock files of one index folder, held by the operating system: a program that is killed frees
 * its lock at once, and one that is paused keeps it. Each is an empty SQLite database, beside the
 * ledger and apart from it, so no ledger transaction is open while a lock is held.
 *
 * Never open a lock file with `fs` in a process that may hold it: when any handle on a file is
 * closed, POSIX drops every lock the process has on it. The same holds for `ledger.db` and the
 * files beside it.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexError } from "./errors.ts";

/**
 * One for a step's take and commit, one for preparing the documents of jobs, one for upkeep, one
 * for publishing, one for deleting from the copy.
 */
const NAMES = ["step", "prepare", "upkeep", "publish", "delete"] as const;
export type LockName = (typeof NAMES)[number];

export interface Held {
  /** Frees the lock. A second call does nothing. */
  release(): void;
}

const SQLITE_BUSY = 5;
/** How often a waiting program asks again. */
const ASK_MS = 15;

export const lockPath = (dir: string, name: LockName) => join(dir, `${name}.lock`);
/** Held by the program that is next, while it waits, so that a program locking again and again cannot keep it out. */
const turnPath = (dir: string, name: LockName) => join(dir, `${name}.wait.lock`);

/** The names of a folder's lock files, for code that reads the folder to skip. */
export const LOCK_FILES = [
  ...NAMES.flatMap((name) => [`${name}.lock`, `${name}.wait.lock`]),
  "serving.lock",
];

function hold(path: string): Held | undefined {
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return { release: () => void (db.isOpen && db.close()) };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

const holderPath = (dir: string, holder: string) => join(dir, `holder.${holder}.lock`);

/**
 * A lock of one program's own, under a name it chose: while it is held, the other programs on the
 * folder know that the program lives.
 */
export function holderLock(dir: string, holder: string): Held {
  const held = hold(holderPath(dir, holder))!;
  return {
    release() {
      held.release();
      rmSync(holderPath(dir, holder), { force: true });
    },
  };
}

/** Whether the program of this name has ended. Its lock file goes then. */
export function holderEnded(dir: string, holder: string): boolean {
  const free = hold(holderPath(dir, holder));
  if (!free) return false;
  free.release();
  rmSync(holderPath(dir, holder), { force: true });
  return true;
}

/** Takes a lock of the folder `dir` when no program holds it or waits for it. */
export function tryLock(dir: string, name: LockName): Held | undefined {
  const turn = hold(turnPath(dir, name));
  try {
    return turn && hold(lockPath(dir, name));
  } finally {
    turn?.release();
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
  { timeoutMs = 60_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Held> {
  const end = performance.now() + timeoutMs;
  let turn: Held | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      turn ??= hold(turnPath(dir, name));
      const held = turn && hold(lockPath(dir, name));
      if (held) return held;
      if (performance.now() >= end)
        throw new GroveIndexError(
          "store_locked",
          `Another program holds the ${name} lock at ${lockPath(dir, name)}.`,
          { details: { path: lockPath(dir, name), timeoutMs } },
        );
      await sleep(ASK_MS, undefined, { signal });
    }
  } finally {
    turn?.release();
  }
}

/** Held by the server on a folder whose index a second one can take over, for as long as it runs. */
const SERVING = "serving.lock";

/**
 * Says that this server publishes the folder and that `published.json` is what the copy holds. Fails
 * with `store_locked` when another one does and does not end within a few seconds.
 */
export function serveFolder(dir: string): Held {
  const db = new DatabaseSync(join(dir, SERVING), { timeout: 5_000 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return { release: () => void (db.isOpen && db.close()) };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new GroveIndexError(
      "store_locked",
      `Another server with --take-over runs on the index folder ${dir}.`,
      { hint: "Give each server a folder of its own.", cause: error },
    );
  }
}

/** Whether such a server runs on the folder now. Programs that ask at once do not see each other. */
export function isServed(dir: string): boolean {
  if (!existsSync(join(dir, SERVING))) return false;
  const db = new DatabaseSync(join(dir, SERVING), { timeout: 0 });
  try {
    db.exec("SELECT name FROM sqlite_master");
    return false;
  } catch (error) {
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return true;
    throw error;
  } finally {
    db.close();
  }
}
