import { readFileSync, readlinkSync } from "node:fs";
import { mkdir, open, readFile, stat, unlink, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexError } from "./errors.ts";

const STALE_EMPTY_MS = 10_000;
/** How often a holder touches its lock, and how long an untouched one lasts. */
const BEAT_MS = 5_000;
const STALE_BEAT_MS = 30_000;

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** When a process started, in clock ticks since boot. Only Linux says. */
function startOf(pid: number): string {
  const stat = attempt(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  // The second field is the program's name in brackets, which may itself hold spaces.
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "-";
}

/**
 * Where this process's id means something: this boot and PID namespace, or this host. A restarted
 * container gives its server the same id again, and two containers cannot see each other's.
 */
const SPACE = (() => {
  const boot = attempt(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  const namespace = attempt(() => readlinkSync("/proc/self/ns/pid"));
  return boot && namespace ? `${boot}/${namespace}` : encodeURIComponent(hostname());
})();
const OWNER = `${process.pid} ${startOf(process.pid)} ${SPACE}\n`;

function lockPath(storeDir: string): string {
  return join(storeDir, "write.lock");
}

export class WriteLock {
  readonly path: string;
  private readonly beat: NodeJS.Timeout;
  constructor(path: string) {
    this.path = path;
    this.beat = setInterval(() => {
      const now = new Date();
      utimes(path, now, now).catch(() => undefined);
    }, BEAT_MS).unref();
  }

  async release(): Promise<void> {
    clearInterval(this.beat);
    try {
      const text = await retryBusy(() => readFile(this.path, "utf8"));
      if (text !== OWNER) return;
      await retryBusy(() => unlink(this.path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}

/**
 * On Windows a file that another handle is creating, reading or deleting refuses an open or an
 * unlink with one of these codes for a few milliseconds. They are contention, not a permission
 * problem, so the operation is tried again.
 */
function busy(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return (
    process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")
  );
}

async function retryBusy<T>(operation: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await operation();
    } catch (e) {
      if (!busy(e) || tries >= 10) throw e;
      await sleep(5 * tries);
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The lock's state and the exact text it was judged on. */
async function heldState(
  path: string,
): Promise<{ state: "free" | "held" | "stale"; text?: string }> {
  let text: string;
  try {
    text = await retryBusy(() => readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "free" };
    // Still busy after the retries: another process is working on the lock, so it counts as held.
    if (busy(e)) return { state: "held" };
    throw e;
  }
  const untouchedFor = async (ms: number) => {
    try {
      const { mtimeMs } = await stat(path);
      return { state: Date.now() - mtimeMs > ms ? ("stale" as const) : ("held" as const), text };
    } catch {
      return { state: "free" as const };
    }
  };
  const [id = "", start = "-", space] = text.trim().split(" ");
  const pid = Number.parseInt(id, 10);
  if (!Number.isInteger(pid) || pid <= 0) return untouchedFor(STALE_EMPTY_MS);
  // Another container or host holds it, so only its touches show that it lives.
  if (space !== undefined && space !== SPACE) return untouchedFor(STALE_BEAT_MS);
  const same = start === "-" || start === startOf(pid);
  return { state: alive(pid) && same ? "held" : "stale", text };
}

/**
 * Removes a stale lock so that only one process can: the remover first takes
 * `write.lock.takeover` by exclusive create, then re-reads the lock and removes it only while it
 * still holds the same dead text. A second process that judged the same lock stale finds either
 * the guard held or, once it is free, the winner's live lock, and removes nothing. A guard left
 * by a process that died inside this window (milliseconds) is cleared after STALE_EMPTY_MS.
 */
async function removeStale(path: string, staleText: string): Promise<void> {
  const guard = `${path}.takeover`;
  let handle;
  try {
    handle = await open(guard, "wx");
  } catch (e) {
    if (busy(e)) return;
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    try {
      const { mtimeMs } = await stat(guard);
      if (Date.now() - mtimeMs > STALE_EMPTY_MS) await unlink(guard);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return;
  }
  try {
    await handle.writeFile(OWNER);
    await handle.close();
    handle = undefined;
    const now = await heldState(path);
    if (now.state === "stale" && now.text === staleText) {
      try {
        await retryBusy(() => unlink(path));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !busy(e)) throw e;
      }
    }
  } finally {
    await handle?.close();
    await unlink(guard).catch(() => undefined);
  }
}

export async function tryAcquireWriteLock(storeDir: string): Promise<WriteLock | undefined> {
  await mkdir(storeDir, { recursive: true });
  const path = lockPath(storeDir);
  for (let tries = 0; tries < 2; tries++) {
    try {
      const handle = await retryBusy(() => open(path, "wx"));
      try {
        await handle.writeFile(OWNER);
      } finally {
        await handle.close();
      }
      return new WriteLock(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" && !busy(e)) throw e;
    }
    const { state, text } = await heldState(path);
    if (state === "held") return undefined;
    if (state === "stale") await removeStale(path, text as string);
  }
  return undefined;
}

export async function acquireWriteLock(
  storeDir: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<WriteLock> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const pollMs = opts.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lock = await tryAcquireWriteLock(storeDir);
    if (lock) return lock;
    if (Date.now() >= deadline) {
      throw new GroveIndexError(
        "store_locked",
        `Another process holds the search store write lock at ${lockPath(storeDir)}.`,
        { details: { path: lockPath(storeDir), timeoutMs } },
      );
    }
    await sleep(pollMs);
  }
}

export async function lockHeldByOther(storeDir: string): Promise<boolean> {
  return (await heldState(lockPath(storeDir))).state === "held";
}
