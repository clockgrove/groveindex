/** Notes what an upkeep does to each table, for the server's log. */
import type * as Lance from "@lancedb/lancedb";
import type { UpkeepWork, WorkKind } from "../telemetry.ts";

export interface Timing {
  startedAt: number;
  ms: number;
}

/** What one call of LanceDB's `optimize` did, beside taking rows into the indexes. */
export interface Optimized {
  deferred?: boolean;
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
  work: () => Promise<Optimized | Timing | boolean | undefined | void>,
): Promise<void | false> {
  // What the log says must not end an upkeep.
  const behind = t === "gone" ? 0 : t && (await rowsBehind(t, column).catch(() => undefined));
  const startedAt = Date.now();
  const began = performance.now();
  const add = (kind: WorkKind, failed?: { error: unknown }, timing?: Timing) =>
    did.push({
      kind,
      table,
      column,
      startedAt: timing?.startedAt ?? startedAt,
      ms: timing?.ms ?? performance.now() - began,
      ...(behind !== undefined && { behind }),
      ...(failed && {
        failed: true,
        message: failed.error instanceof Error ? failed.error.message : String(failed.error),
      }),
    });
  let done: Optimized | Timing | boolean | undefined | void;
  try {
    done = await work();
  } catch (error) {
    add(kind, { error });
    throw error;
  }
  if (typeof done === "object" && "startedAt" in done) return void add(kind, undefined, done);
  if (done === false) return false;
  if (kind === "indexes" || kind === "erasure" || done === true) return void add(kind);
  if (!done) return;
  if (done.deferred) return false;
  const { merged, deleted } = done;
  const kinds: Partial<Record<WorkKind, boolean>> = {
    merge: merged,
    indexes: !!behind,
    versions: deleted,
  };
  const most = ([kind, "merge", "indexes", "versions"] as const).find((one) => kinds[one]);
  if (most) add(most);
}
