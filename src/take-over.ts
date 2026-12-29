/**
 * What a server needs to take an index over by itself, where every server of the index has that
 * setting: which part it has at its start, how long the writer has been silent, and the sign of
 * life it sends itself while its folder becomes the writer's.
 *
 * What is safe never depends on a clock: a server writes only what it lands under the tag of the
 * record it read. The count only says when to try.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Applied,
  type Bucket,
  noteFollowing,
  otherSetting,
  PULSE_MS,
  readable,
  readCurrent,
  repairAsked,
  Replaced,
  swap,
  takesOver,
} from "./bucket-copy.ts";
import { deleted, privateFolder, syncFolders } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import {
  ADOPTING,
  FOLDER_FORMAT_VERSION,
  FOLLOWING,
  PUBLISHED,
  REPAIRING,
  repairNoted,
  RESTORED,
  RESTORING,
  TRIED,
} from "./index-format.ts";
import { Ledger } from "./ledger.ts";
import { ownFolder } from "./ledger-lock.ts";

/** How long `current` stands still before the second server takes the index over. */
export const SILENT_MS = 30_000;
/** The longest time between two reads over which the count goes on. */
const GAP_MS = 5_000;

/** The files and folders that a follower keeps for its searches after the copy names them no more. */
export class Leftovers {
  /** When each was first seen so: never, for one that could not be deleted. */
  private readonly since = new Map<string, number>();
  private failure?: unknown;

  /** Takes over what the copy does not name now. */
  seen(paths: string[], now: number): void {
    const unnamed = new Set(paths);
    for (const path of this.since.keys()) if (!unnamed.has(path)) this.since.delete(path);
    for (const path of unnamed) if (!this.since.has(path)) this.since.set(path, now);
  }

  /** Deletes what has been kept for `keepMs`, each once, and answers what a delete failed with. */
  async drop(dir: string, now: number, keepMs: number): Promise<unknown> {
    let failed: unknown;
    for (const [path, since] of this.since) {
      if (now - since < keepMs) continue;
      try {
        await deleted(join(dir, path));
        this.since.delete(path);
      } catch (error) {
        failed ??= error;
        this.since.set(path, Number.POSITIVE_INFINITY);
      }
    }
    if (failed !== undefined) this.failure = failed;
    return failed;
  }

  /** What the last such delete failed with, while its file or folder is there. */
  get undeleted(): unknown {
    return [...this.since.values()].includes(Number.POSITIVE_INFINITY) ? this.failure : undefined;
  }
}

/**
 * How long this server has seen the record it holds unchanged. Only reads that succeed count, and
 * only while they follow each other closely: after an outage of the bucket, a pause of this process
 * or a long download, it counts from the start, and the writer has the whole time to show itself.
 */
export class Silence {
  private since?: number;
  private last?: number;

  /** A read that was sent and answered at these times showed the record that is held. */
  unchanged(sent: number, answered: number): boolean {
    if (this.last !== undefined && sent - this.last > GAP_MS) this.since = undefined;
    this.last = answered;
    this.since ??= answered;
    return sent - this.since >= SILENT_MS;
  }

  broken(): void {
    this.since = undefined;
    this.last = undefined;
  }
}

/** What a folder with documents of its own gets where the bucket holds another index. */
const anotherIndex = (dir: string, landed?: string) =>
  new GroveIndexError(
    "store_settings_invalid",
    `The bucket holds another index than the folder ${dir}. Nothing was changed.`,
    {
      hint: `To keep the folder's index, give --copy ${landed ? "the place it had before: its copy is there" : "a prefix that holds nothing"}. To use the bucket's index, give --index an empty folder.`,
    },
  );

const tablesIn = async (dir: string): Promise<string[]> =>
  existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".lance")) : [];

/**
 * Whether a folder without a ledger, or with one that was never used, has tables that nothing says
 * are a copy's. They are an index's own, as earlier versions wrote it. With one of these notes the
 * folder was made from a copy, or is to be.
 */
export async function ownTables(dir: string): Promise<boolean> {
  const noted = [FOLLOWING, ADOPTING, REPAIRING].some((note) => existsSync(join(dir, note)));
  return !noted && (await tablesIn(dir)).length > 0;
}

/** Refuse another index before replacing the folder. An unused ledger can sit beside older tables. */
export async function checkFolderIndex(
  dir: string,
  ledger: Ledger | undefined,
  copy: string | undefined,
) {
  const marks = ledger?.marks();
  const index = marks?.index;
  const used = (ledger && ledger.last() > 0) || (!index && (await ownTables(dir)));
  if (used && (!index || index !== copy)) throw anotherIndex(dir, marks?.landed);
  return marks;
}

/**
 * Which part a server has at its start. It goes on as the writer when the bucket's record carries a
 * mark of its folder and the folder is complete, or when the bucket holds no index yet. Else it is
 * the second one: what its folder held as a writer is dropped, as another server has what was
 * answered. So is all of a folder that was found damaged: it downloads the index again, and the
 * server that is whole can take the index over meanwhile. `follow` says that it was told to follow,
 * which it may beside a writer without the setting.
 */
export async function partAtStart(
  bucket: Bucket,
  dir: string,
  follow: boolean,
): Promise<"writer" | "second"> {
  const now = await readCurrent(bucket);
  const ledgered = existsSync(join(dir, "ledger.db"));
  if (!now) {
    // A second server's folder is no index of its own: its tables lack what the ledger holds.
    const second = !ledgered && (await tablesIn(dir)).length > 0;
    if (follow || second) readable(now, FOLDER_FORMAT_VERSION);
    return "writer";
  }
  const { record } = readable(now, FOLDER_FORMAT_VERSION);
  const noted = await repairNoted(dir);
  // Where a second server has downloaded every file again already, it only reads them.
  let damaged = noted !== undefined && (ledgered || noted !== TRIED);
  const ledger = ledgered ? new Ledger(dir) : undefined;
  try {
    const marks = await checkFolderIndex(dir, ledger, record.index);
    if (marks) {
      const { landed, sending, pulse } = marks;
      const own = [landed, sending, pulse].includes(record.mark);
      // With a mark of the folder, the restore that the note is of was not made.
      if (own) await rm(join(dir, RESTORED), { force: true });
      if (own && !existsSync(join(dir, ADOPTING))) {
        // Once every file was downloaded again and that did not help, it is not done again.
        if (noted === TRIED) return "writer";
        // The folder may not have taken the note.
        damaged ||= takesOver(record) && (await repairAsked(bucket));
        if (!damaged) return "writer";
        if (!takesOver(record))
          throw new GroveIndexError("store_corrupt", `The index is damaged: ${dir}`, {
            hint: "Start this server once with --saved-in-copy and without --take-over: that repairs the index from its copy.",
            details: { path: dir },
          });
      }
    }
  } finally {
    ledger?.close();
  }
  if (!takesOver(record) && !follow) throw otherSetting(false);
  await privateFolder(dir);
  const held = await ownFolder(dir);
  try {
    await dropped(dir, { ledgered, damaged });
  } finally {
    held.release();
  }
  return "second";
}

/** Has a server that follows a copy download all of it again when its folder was found damaged. */
export async function dropNoted(dir: string): Promise<void> {
  const noted = await repairNoted(dir);
  if (noted === undefined || noted === TRIED) return;
  const held = await ownFolder(dir);
  try {
    await dropped(dir, { ledgered: false, damaged: true });
  } finally {
    held.release();
  }
}

/**
 * Whether the folder holds no index of its own, for a server that is to follow a copy there. A
 * ledger that was never used, as a start that was refused leaves it, is dropped. Any other is an
 * index's own, and stays, as tables do that did not come from a copy.
 */
export async function dropUnused(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, "ledger.db"))) return !(await ownTables(dir));
  const held = await ownFolder(dir);
  try {
    const ledger = new Ledger(dir, { owned: true });
    try {
      const { index, landed, base, sending } = ledger.marks();
      if (ledger.last() > 0 || index || landed || base || sending) return false;
      if (await ownTables(dir)) return false;
    } finally {
      ledger.close();
    }
    await dropped(dir, { ledgered: true, damaged: false });
    return true;
  } finally {
    held.release();
  }
}

/** Drops what a folder that is held alone has of the writer it was, or all of it when it is damaged. */
async function dropped(dir: string, o: { ledgered: boolean; damaged: boolean }) {
  const { ledgered, damaged } = o;
  if (damaged) await writeFile(join(dir, REPAIRING), "");
  // What stays is of the copy, and no other note says so from here on.
  else if ((await tablesIn(dir)).length) await noteFollowing(dir);
  // The ledger first: without it the folder is a second server's, however far this gets.
  for (const suffix of ["", "-wal", "-shm"])
    await rm(join(dir, `ledger.db${suffix}`), { force: true });
  if (ledgered) await syncFolders(dir, dir);
  for (const name of [ADOPTING, PUBLISHED, RESTORED, RESTORING, "queue", "parts"])
    await rm(join(dir, name), { recursive: true, force: true });
  if (damaged) {
    for (const name of await tablesIn(dir)) await rm(join(dir, name), { recursive: true });
    await syncFolders(dir, dir);
    await writeFile(join(dir, REPAIRING), TRIED);
  }
}

/**
 * Sends the sign of life for a server whose swap has landed and whose folder is not the writer's
 * yet. `stop` answers with the record as the last pulse left it, or fails when another server has
 * taken the index over meanwhile.
 */
export function pulsing(bucket: Bucket, claimed: Applied, closed: AbortSignal) {
  let now = claimed;
  let lost: Replaced | undefined;
  const over = new AbortController();
  const signal = AbortSignal.any([over.signal, closed]);
  const running = (async () => {
    for (;;) {
      await sleep(PULSE_MS, undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
      const record = { ...now.record, mark: randomUUID() };
      const sent = await swap(bucket, JSON.stringify(record), now.etag, { closed });
      if (!sent.landed) {
        lost = new Replaced();
        return;
      }
      now = sent.now!;
    }
  })();
  running.catch(() => {});
  return {
    async stop(): Promise<Applied> {
      over.abort();
      await running;
      if (lost) throw lost;
      return now;
    },
  };
}
