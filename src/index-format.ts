import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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

// LanceDB exports its dist entry point but not its package.json.
const writer = {
  groveIndexVersion: packageVersion,
  lanceVersion: (
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.resolve("@lancedb/lancedb")), "utf8"),
    ) as { version: string }
  ).version,
};

export function unsupportedFormat(cause?: unknown, found?: [number, number]): GroveIndexError {
  if (found)
    return new GroveIndexError(
      "index_format_unsupported",
      `The index is of format ${found[0]}, and this version of GroveIndex reads format ${found[1]}.`,
      {
        hint: "Build the index again in an empty store, or use the GroveIndex version that wrote it.",
        details: { formatVersion: found[0], supported: found[1] },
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

async function updateWriter(
  table: Table,
  { formatVersion, groveIndexVersion, lanceVersion }: IndexFormat,
) {
  const result = await table.update({
    where: `formatVersion = ${formatVersion}`,
    values: { groveIndexVersion, lanceVersion },
  });
  if (result.rowsUpdated !== 1) throw unsupportedFormat();
}

export async function checkFormat(
  db: Connection,
  writing: boolean,
  handles?: Map<string, Table>,
): Promise<IndexFormat> {
  const version = FOLDER_FORMAT_VERSION;
  let table: Table | undefined;
  try {
    let rows;
    try {
      // Reuse the handle only. Every guard still reads and validates the live record.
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
      rows = await table.query().limit(2).toArray();
    } catch (cause) {
      throw unsupportedFormat(cause);
    }
    const row = rows[0];
    if (rows.length === 1 && Number.isInteger(row.formatVersion) && row.formatVersion !== version)
      throw unsupportedFormat(undefined, [row.formatVersion, version]);
    if (
      rows.length !== 1 ||
      row?.formatVersion !== version ||
      typeof row.groveIndexVersion !== "string" ||
      !row.groveIndexVersion.trim() ||
      typeof row.lanceVersion !== "string" ||
      !row.lanceVersion.trim()
    )
      throw unsupportedFormat();
    const { formatVersion, groveIndexVersion, lanceVersion } = row;
    const record = { formatVersion, groveIndexVersion, lanceVersion };
    if (writing && !sameWriter(record, current)) {
      await updateWriter(table, current);
      return { ...current };
    }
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
/** In the folder of a server that stands by to take an index over, for as long as it does. */
export const FOLLOWING = "following";
/**
 * In the folder of a server whose index a second one can take over: the version of each table that
 * the copy holds. Another program on the folder shows no more than that, and makes no save.
 */
export const PUBLISHED = "published.json";
/** In a folder that was found damaged, until a start has restored it and read all of it. */
export const REPAIRING = "repairing";
/** What that file holds once a start restored every file and the folder was still damaged. */
export const TRIED = "still damaged";
/** What that file holds, when it is there. */
export const repairNoted = (dir: string): Promise<string | undefined> =>
  readFile(join(dir, REPAIRING), "utf8").catch(() => undefined);

/** What a program gets that would save in the folder of such a server, or of the second one. */
export const notWriter = () =>
  new GroveIndexError(
    "store_locked",
    "A second server can take this index over, so only the server that writes it saves here.",
    { hint: "Send the save to the server." },
  );
