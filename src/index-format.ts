import { readFileSync } from "node:fs";
import type { Connection, Table } from "@lancedb/lancedb";
import { GroveIndexError } from "./errors.ts";
import { packageVersion } from "./version.ts";

export interface IndexFormat {
  formatVersion: number;
  groveIndexVersion: string;
  lanceVersion: string;
}

export const FORMAT_TABLE = "index_format";
const FORMAT_VERSION = 1;

// LanceDB exports its dist entry point but not its package.json.
const writer = {
  groveIndexVersion: packageVersion,
  lanceVersion: (
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.resolve("@lancedb/lancedb")), "utf8"),
    ) as { version: string }
  ).version,
};

export function unsupportedFormat(cause?: unknown): GroveIndexError {
  return new GroveIndexError(
    "index_format_unsupported",
    "The index format record is missing, unreadable or unsupported.",
    { hint: "Use a compatible GroveIndex version or build a new index in an empty store.", cause },
  );
}

export async function initializeFormat(db: Connection): Promise<IndexFormat> {
  const record = { formatVersion: FORMAT_VERSION, ...writer };
  const table = await db.createTable(FORMAT_TABLE, [record], { mode: "create" });
  table.close();
  return record;
}

export async function checkFormat(db: Connection, writing: boolean): Promise<IndexFormat> {
  let table: Table | undefined;
  try {
    let rows;
    try {
      table = await db.openTable(FORMAT_TABLE);
      rows = await table.query().limit(2).toArray();
    } catch (cause) {
      throw unsupportedFormat(cause);
    }
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row?.formatVersion !== FORMAT_VERSION ||
      typeof row.groveIndexVersion !== "string" ||
      !row.groveIndexVersion.trim() ||
      typeof row.lanceVersion !== "string" ||
      !row.lanceVersion.trim()
    )
      throw unsupportedFormat();
    const { formatVersion, groveIndexVersion, lanceVersion } = row;
    if (
      writing &&
      (groveIndexVersion !== writer.groveIndexVersion || lanceVersion !== writer.lanceVersion)
    ) {
      const result = await table.update({
        where: `formatVersion = ${FORMAT_VERSION}`,
        values: writer,
      });
      if (result.rowsUpdated !== 1) throw unsupportedFormat();
      return { formatVersion, ...writer };
    }
    return { formatVersion, groveIndexVersion, lanceVersion };
  } finally {
    table?.close();
  }
}
