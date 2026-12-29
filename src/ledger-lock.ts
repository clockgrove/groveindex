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
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { operation } from "./telemetry.ts";
import { GroveIndexError } from "./errors.ts";

/**
 * One for a step's take and commit, one for preparing the documents of jobs, one for upkeep, one
 * for publishing, one for deleting from the copy, one for the job that changes the embedders.
 */
const NAMES = ["step", "prepare", "upkeep", "publish", "delete", "reindex"] as const;
export type LockName = (typeof NAMES)[number];

export interface Held {
  /** Frees the lock. A second call does nothing. */
  release(): void;
}

const SQLITE_BUSY = 5;
/** How often a waiting program asks again. */
export const ASK_MS = 15;

export const lockPath = (dir: string, name: LockName) => join(dir, `${name}.lock`);
/** Held by the program that is next, while it waits, so that a program locking again and again cannot keep it out. */
const turnPath = (dir: string, name: LockName) => join(dir, `${name}.wait.lock`);

/** Shared by every program that has the folder's ledger open, and held alone by one that replaces the folder. */
const OPEN = "open.lock";

/** The names of a folder's lock files, for code that reads the folder to skip. */
export const LOCK_FILES = [
  ...NAMES.flatMap((name) => [`${name}.lock`, `${name}.wait.lock`]),
  OPEN,
  "serving.lock",
];

export function hold(path: string): Held | undefined {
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

/** Shares the folder while its ledger is open. Fails with `store_locked` while a program replaces it. */
export function shareFolder(dir: string, timeoutMs: number): Held {
  const db = new DatabaseSync(join(dir, OPEN), { timeout: timeoutMs });
  try {
    // The read keeps its shared lock until the transaction ends.
    db.exec("BEGIN; SELECT name FROM sqlite_master");
    return { release: () => void (db.isOpen && db.close()) };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new GroveIndexError(
      "store_locked",
      `The index folder ${dir} is being replaced by a copy from a bucket.`,
      { hint: "Try again once that is done.", cause: error },
    );
  }
}

/** How long a program that replaces a folder waits for others to close it, such as a command that is about to end. */
const CLOSING_MS = 5_000;

/** Keeps every other program from opening the ledger of a folder, or answers `undefined` while one has it open. */
function own(dir: string): Held | undefined {
  const db = new DatabaseSync(join(dir, OPEN), { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    // A program of an earlier version has the ledger open and does not share this lock.
    if (existsSync(join(dir, "ledger.db"))) {
      const ledger = new DatabaseSync(join(dir, "ledger.db"), { timeout: 0 });
      try {
        ledger.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK");
      } catch (error) {
        // A damaged one is for the caller to judge: no program has it in use.
        if ((error as { errcode?: number }).errcode === SQLITE_BUSY) throw error;
      } finally {
        ledger.close();
      }
    }
    return { release: () => void (db.isOpen && db.close()) };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

/**
 * Holds a folder alone, to replace what it holds: no other program has its ledger open, and none can
 * open it until the release. Fails with `store_locked` when one keeps it open.
 */
export async function ownFolder(dir: string): Promise<Held> {
  for (const end = performance.now() + CLOSING_MS; ; await sleep(ASK_MS)) {
    const held = own(dir);
    if (held) return held;
    if (performance.now() >= end)
      throw new GroveIndexError(
        "store_locked",
        `Another program has the index folder ${dir} open, so it cannot be replaced by the copy in the bucket. Nothing was changed.`,
        { hint: "Stop every program that uses the folder, or give another, empty folder." },
      );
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

// Keep this off disk. Opening a lock file to read diagnostics can release the lock.
const owners = new Map<string, { work: string; began: number }>();
export const lockTimeouts = new WeakMap<
  GroveIndexError,
  { name: LockName; work: string; heldMs?: number }
>();

function acquire(dir: string, name: LockName, work?: string): Held | undefined {
  const path = resolve(lockPath(dir, name));
  const held = hold(path);
  if (!held) return;
  const owner = {
    work: work ?? (name === "step" ? (operation()?.work ?? "write") : name),
    began: performance.now(),
  };
  owners.set(path, owner);
  return {
    release() {
      if (owners.get(path) === owner) owners.delete(path);
      held.release();
    },
  };
}

/** Takes a lock of the folder `dir` when no program holds it or waits for it. */
export function tryLock(dir: string, name: LockName, work?: string): Held | undefined {
  const turn = hold(turnPath(dir, name));
  try {
    return turn && acquire(dir, name, work);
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
  {
    timeoutMs = 60_000,
    signal,
    work,
  }: { timeoutMs?: number; signal?: AbortSignal; work?: string } = {},
): Promise<Held> {
  const end = performance.now() + timeoutMs;
  let turn: Held | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      turn ??= hold(turnPath(dir, name));
      const held = turn && acquire(dir, name, work);
      if (held) return held;
      const now = performance.now();
      if (now >= end) {
        const owner = owners.get(resolve(lockPath(dir, name)));
        const error = new GroveIndexError(
          "store_locked",
          `Another program holds the ${name} lock at ${lockPath(dir, name)}.`,
          { details: { path: lockPath(dir, name), timeoutMs } },
        );
        lockTimeouts.set(
          error,
          owner
            ? { name, work: owner.work, heldMs: Math.round(now - owner.began) }
            : { name, work: "unknown" },
        );
        throw error;
      }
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
