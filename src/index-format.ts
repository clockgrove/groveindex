import { readFileSync } from "node:fs";
import type { Connection, Table } from "@lancedb/lancedb";
import { z } from "zod";
import type { CommitStep } from "./commit-intent.ts";
import { GroveIndexError } from "./errors.ts";
import { packageVersion } from "./version.ts";

export interface IndexFormat {
  formatVersion: number;
  groveIndexVersion: string;
  lanceVersion: string;
}

export const FORMAT_TABLE = "index_format";
/**
 * Every version reads this record at each table access and refuses a number it does not know, which
 * is all that stops an older one from serving and writing tables a newer one has left behind.
 */
export const FORMAT_VERSION = 2;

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

const current = { formatVersion: FORMAT_VERSION, ...writer };
const formatPayload = z.strictObject({
  formatVersion: z.literal(FORMAT_VERSION),
  groveIndexVersion: z.string().regex(/\S/),
  lanceVersion: z.string().regex(/\S/),
});

function sameWriter(a: IndexFormat, b: IndexFormat) {
  return a.groveIndexVersion === b.groveIndexVersion && a.lanceVersion === b.lanceVersion;
}

export function formatStep(record: IndexFormat | undefined): CommitStep | undefined {
  if (record && sameWriter(record, current)) return;
  return { table: FORMAT_TABLE, kind: record ? "update" : "create", payload: current };
}

export function verifyFormatCreation(record: IndexFormat, payload: unknown) {
  if (!sameWriter(record, formatPayload.parse(payload))) throw unsupportedFormat();
}

export async function initializeFormat(
  db: Connection,
  record = { ...current },
): Promise<IndexFormat> {
  const table = await db.createTable(FORMAT_TABLE, [record], { mode: "create" });
  table.close();
  return record;
}

export async function applyFormat(db: Connection, step: CommitStep, guard: () => number) {
  const record = formatPayload.parse(step.payload);
  if (step.kind === "create") {
    guard();
    await initializeFormat(db, record);
  } else if (step.kind === "update") {
    const table = await db.openTable(FORMAT_TABLE);
    try {
      guard();
      await updateWriter(table, record);
    } finally {
      table.close();
    }
  } else throw unsupportedFormat();
  return true;
}

async function updateWriter(table: Table, { groveIndexVersion, lanceVersion }: IndexFormat) {
  const result = await table.update({
    where: `formatVersion = ${FORMAT_VERSION}`,
    values: { groveIndexVersion, lanceVersion },
  });
  if (result.rowsUpdated !== 1) throw unsupportedFormat();
}

export async function checkFormat(
  db: Connection,
  writing: boolean,
  handles?: Map<string, Table>,
): Promise<IndexFormat> {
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
