import { readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Connection, Table } from "@lancedb/lancedb";
import { GroveIndexError } from "./errors.ts";
import { packageVersion } from "./version.ts";

export interface IndexFormat {
  formatVersion: number;
  groveIndexVersion: string;
  lanceVersion: string;
}

export const FORMAT_TABLE = "index_format";
/**
 * The number of an index, which keeps a document in one table, and its waiting work and removals
 * in the ledger. Every version reads this record at each table access and refuses a number it does
 * not know, which is all that stops an older one from serving and writing tables a newer one has
 * left behind.
 */
export const FOLDER_FORMAT_VERSION = 5;
/**
 * The formats this release reads, of an index and of its copy in a bucket: the one it writes, and
 * the one that the next release will write. A change of format ships in two releases, the first of
 * which only adds the format here, so that two releases in a row can always share an index. The
 * tables of the ledger change the same way, with `LEDGERS_READ`.
 *
 * Whoever adds a second format here first settles this: when the next release raises a folder's
 * format while this one publishes that folder's copy, the copy's record can still name the older
 * format, as `BucketCopy` takes the higher of its own and the last record's, not the folder's.
 */
const FORMATS_READ: readonly number[] = [FOLDER_FORMAT_VERSION];
/** The formats of queue files this release reads. A file that names none is of the first. */
const QUEUE_FORMATS_READ: readonly number[] = [1];

/** Whether this release, which writes the format `written`, reads what has the format `found`. */
export const readsFormat = (found: number, written = FOLDER_FORMAT_VERSION) =>
  found === written || FORMATS_READ.includes(found);

/** Whether this release reads the queue files of a format. The work of any other stays waiting. */
export const readsQueueFormat = (format: number) => QUEUE_FORMATS_READ.includes(format);

/**
 * The format a queue file names in its first bytes, as `{"format":2,`: what follows may then have
 * any form, and nobody has to read it to know.
 */
export function queueFormat(start: Buffer): number {
  return Number(/^\{"format":(\d{1,9})[,}]/.exec(start.toString("latin1", 0, 32))?.[1] ?? 1);
}

/** The format of the queue file at `path`, or nothing when the file is gone. */
export async function queueFormatOf(path: string): Promise<number | undefined> {
  const file = await open(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(32), 0, 32, 0);
    return queueFormat(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

// LanceDB exports its dist entry point but not its package.json.
const writer = {
  groveIndexVersion: packageVersion,
  lanceVersion: (
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.resolve("@lancedb/lancedb")), "utf8"),
    ) as { version: string }
  ).version,
};

export function unsupportedFormat(cause?: unknown, found?: number): GroveIndexError {
  if (found !== undefined)
    return new GroveIndexError(
      "index_format_unsupported",
      `The index is of format ${found}, and this version of GroveIndex reads format ${FORMATS_READ.join(" and ")}.`,
      {
        hint: "Build the index again in an empty store, or use the GroveIndex version that wrote it.",
        details: { formatVersion: found, supported: FORMATS_READ },
      },
    );
  return new GroveIndexError(
    "index_format_unsupported",
    "The index format record is missing, unreadable or unsupported.",
    { hint: "Use a compatible GroveIndex version or build a new index in an empty store.", cause },
  );
}

const current = { formatVersion: FOLDER_FORMAT_VERSION, ...writer };

function sameWriter(a: IndexFormat, b: IndexFormat) {
  return a.groveIndexVersion === b.groveIndexVersion && a.lanceVersion === b.lanceVersion;
}

export async function initializeFormat(
  db: Connection,
  record = { ...current },
): Promise<IndexFormat> {
  const table = await db.createTable(FORMAT_TABLE, [record], { mode: "create" });
  table.close();
  return record;
}

/**
 * Names this release as the last writer. The format goes up to the one this release writes and
 * never down: what a later release has written stays in the index.
 */
async function updateWriter(table: Table, held: number): Promise<IndexFormat> {
  const record = { ...writer, formatVersion: Math.max(held, FOLDER_FORMAT_VERSION) };
  const result = await table.update({ where: `formatVersion = ${held}`, values: { ...record } });
  if (result.rowsUpdated !== 1) throw unsupportedFormat();
  return record;
}

export async function checkFormat(
  db: Connection,
  writing: boolean,
  handles?: Map<string, Table>,
  /** Called with the open table before its record is read. */
  reading?: (table: Table) => Promise<void>,
): Promise<IndexFormat> {
  let table: Table | undefined;
  try {
    let rows;
    try {
      // Reuse the handle only. The record is read and validated at every call.
      table = handles?.get(FORMAT_TABLE);
      if (!table) {
        const opened = await db.openTable(FORMAT_TABLE);
        // Another reader may have installed a handle while this one was opening.
        table = handles?.get(FORMAT_TABLE);
        if (table) opened.close();
        else {
          table = opened;
          handles?.set(FORMAT_TABLE, table);
        }
      }
      await reading?.(table);
      rows = await table.query().limit(2).toArray();
    } catch (cause) {
      throw unsupportedFormat(cause);
    }
    const row = rows[0];
    if (rows.length === 1 && Number.isInteger(row.formatVersion) && !readsFormat(row.formatVersion))
      throw unsupportedFormat(undefined, row.formatVersion);
    if (
      rows.length !== 1 ||
      !Number.isInteger(row?.formatVersion) ||
      typeof row.groveIndexVersion !== "string" ||
      !row.groveIndexVersion.trim() ||
      typeof row.lanceVersion !== "string" ||
      !row.lanceVersion.trim()
    )
      throw unsupportedFormat();
    const { formatVersion, groveIndexVersion, lanceVersion } = row;
    const record = { formatVersion, groveIndexVersion, lanceVersion };
    if (writing && !(sameWriter(record, current) && formatVersion >= FOLDER_FORMAT_VERSION))
      return await updateWriter(table, formatVersion);
    return record;
  } finally {
    if (!handles) table?.close();
  }
}

/** In an index folder from the start of an adopt of a bucket's copy until the adopt is complete. */
export const ADOPTING = "adopting";

/** Inside an index folder: the folder in which a server builds the state of a snapshot. */
export const RESTORING = "restoring";
/**
 * In an index folder from the moment its server sets the index's copy back to a snapshot, until a
 * start has made the folder what the copy holds, or it is known that nothing was changed. It holds
 * the marks that `current` has if the restore was made. The folder's ledger takes no write then.
 */
export const RESTORED = "restored";
/**
 * In a folder whose tables are of a copy in a bucket and that has no ledger, so that it is not taken
 * for an index's own: from before its first file, or from before its ledger goes, until its ledger
 * is in place. That is the folder of a server that follows the copy, also one that stands by to take
 * the index over, and one that is being restored.
 */
export const FOLLOWING = "following";
/**
 * In the folder of a server whose index a second one can take over: the version of each table that
 * the copy holds. Another program on the folder shows no more than that, and makes no save.
 */
export const PUBLISHED = "published.json";
/** In a folder that was found damaged, until a start has restored it and read all of it. */
export const REPAIRING = "repairing";
/**
 * What that file holds once every file was downloaded again: on a server that writes the index when
 * the folder was still damaged then, and on one that follows it until all of the folder was read.
 * What is damaged after that is damaged in the copy, so it is not downloaded once more.
 */
export const TRIED = "still damaged";
/** What that file holds, when it is there. */
export const repairNoted = (dir: string): Promise<string | undefined> =>
  readFile(join(dir, REPAIRING), "utf8").catch(() => undefined);

/** What a program gets that would save in the folder of such a server, or of one that follows it. */
export const notWriter = () =>
  new GroveIndexError(
    "store_locked",
    "The folder follows an index's copy, or a second server can take its index over, so only the server that writes the index saves here.",
    { hint: "Send the save to the server that writes the index." },
  );
