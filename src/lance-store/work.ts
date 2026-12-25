/** Notes what an upkeep does to each table, for the server's log. */
import type * as Lance from "@lancedb/lancedb";
import type { UpkeepWork, WorkKind } from "../telemetry.ts";

/** What one call of LanceDB's `optimize` did, beside taking rows into the indexes. */
export interface Optimized {
  merged: boolean;
  deleted: boolean;
}

/**
 * The rows outside the index of `column`, all that have a vector when it has none yet. Without a
 * column, those outside the text index, or the first index of a table without one.
 */
async function rowsBehind(t: Lance.Table, column?: string): Promise<number | undefined> {
  const all = await t.listIndices();
  const index =
    column === undefined
      ? (all.find(({ columns }) => columns[0] === "_searchText") ?? all[0])
      : all.find(({ columns }) => columns.includes(column));
  if (index) return (await t.indexStats(index.name))?.numUnindexedRows;
  return column === undefined ? 0 : t.countRows(`array_element(${column}, 1) IS NOT NULL`);
}

/**
 * Runs one piece of an upkeep and adds it to `did`, unless it changed nothing, as when the work
 * answers false. One `optimize` can do several kinds of work: it counts as the `kind` it was called
 * for, if it did that. No row waits in a table that is `gone`. Without `t`, nothing is known of them.
 */
export async function noted(
  did: UpkeepWork[],
  {
    kind,
    table,
    t,
    column,
  }: { kind: WorkKind; table: string; t?: Lance.Table | "gone"; column?: string },
  work: () => Promise<Optimized | boolean | undefined | void>,
): Promise<void> {
  // What the log says must not end an upkeep.
  const behind = t === "gone" ? 0 : t && (await rowsBehind(t, column).catch(() => undefined));
  const began = performance.now();
  const add = (kind: WorkKind, failed?: true) =>
    did.push({
      kind,
      table,
      ms: performance.now() - began,
      ...(behind !== undefined && { behind }),
      ...(failed && { failed }),
    });
  let done: Optimized | boolean | undefined | void;
  try {
    done = await work();
  } catch (error) {
    add(kind, true);
    throw error;
  }
  if (done === false) return;
  if (kind === "indexes" || kind === "erasure" || done === true) return void add(kind);
  if (!done) return;
  const { merged, deleted } = done;
  const kinds: Partial<Record<WorkKind, boolean>> = {
    merge: merged,
    indexes: !!behind,
    versions: deleted,
  };
  const most = ([kind, "merge", "indexes", "versions"] as const).find((one) => kinds[one]);
  if (most) add(most);
}
