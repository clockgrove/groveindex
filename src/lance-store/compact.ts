/** Merging a table's files and deleting its old versions. */
import { folderBytes } from "../durable.ts";
import { type Held } from "../ledger-lock.ts";
import type * as Lance from "@lancedb/lancedb";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { UpkeepWork } from "../telemetry.ts";
import type { Optimized } from "./work.ts";

/** The rows a compacted fragment aims for. A small write rewrites fragments below it, not the table. */
export const FRAGMENT_ROWS = 8192;
/** How long a replaced version stays on disk, for the reads still using it. */
export const KEEP_VERSIONS_MS = 2 * 60_000;
/** The size of a table's folder, as a multiple of what is in use, from which replaced files are deleted by themselves. */
export const REPLACED = 1.25;

/**
 * The rows that may wait outside the indexes of a table that is compacted lazily: as many as may
 * wait outside a folder's text index. A lookup compares them one by one.
 */
export const LOOKUP_ROWS = 500;
const LOOKUP_SHARE = 0.005;
/** The files more than a table needs from which they are merged. Each write leaves one, and each version lists all. */
const EXTRA_FILES = 500;

/** The rows that may always wait outside an index, however small it is. */
const WAITING_ROWS = 1000;

/**
 * Whether an index has fallen behind: the rows outside it pass a share of those in it. Searches
 * compare those rows one by one, so they are found all the same.
 */
export const behind = (
  stats: { numIndexedRows: number; numUnindexedRows: number },
  waiting = WAITING_ROWS,
  share = 1 / 4,
) => stats.numUnindexedRows > Math.max(waiting, stats.numIndexedRows * share);

/** Whether so many rows wait outside an index that a lookup of a few keys would notice them. */
export const slowsLookups = (stats: { numIndexedRows: number; numUnindexedRows: number }) =>
  behind(stats, LOOKUP_ROWS, LOOKUP_SHARE);

/**
 * Compacts the table in `folder`, brings its indexes up to date and deletes the versions made before
 * `replacedBefore`. With `lazily`, files are merged only once the rows outside the first index pass
 * a quarter of those in it, or many small files wait, so many small writes rewrite an amount of data
 * proportional to the table. Until then the indexes alone take the new rows in, once a lookup would
 * notice them, and the versions go when they take a quarter of what the table does. Answers what it
 * did, if anything.
 */
export async function compact(
  t: Lance.Table,
  folder: string,
  replacedBefore: number,
  lazily = false,
): Promise<Optimized | undefined> {
  if (lazily) {
    const [index] = await t.listIndices();
    const stats = index && (await t.indexStats(index.name));
    if (stats && !behind(stats)) {
      const { totalBytes, numRows, fragmentStats } = await t.stats();
      if (fragmentStats.numFragments <= numRows / FRAGMENT_ROWS + EXTRA_FILES)
        // Each deletion also takes the new rows into the indexes.
        return slowsLookups(stats) || (await folderBytes(folder)) > REPLACED * totalBytes
          ? pruneTable(t, replacedBefore)
          : undefined;
    }
  }
  return mergeFiles(t, replacedBefore);
}

/**
 * A background merge competes with a save for disk and processors, and the copy has to
 * publish the rewritten files too. Aim for two target fragments per background pass.
 * An explicit optimization always takes all the tasks.
 */
export function mergeFiles(t: Lance.Table, replacedBefore: number, background = false) {
  return pastNoVectors(t, replacedBefore, async (before) => {
    const budget = 2 * FRAGMENT_ROWS;
    const optimize = (limited: boolean) =>
      t.optimize({
        cleanupOlderThan: new Date(before),
        compactionOptions: {
          targetRowsPerFragment: FRAGMENT_ROWS,
          ...(limited && { maxSourceRows: budget }),
        },
      });
    const first = await optimize(background);
    if (!background || first.compaction.fragmentsRemoved || (await t.stats()).numRows <= budget)
      return first;

    // Lance takes whole tasks in order. An oversized first task would block
    // every later pass. Let Lance try once without the limit, keeping the
    // cleanup counts from the first pass even if there were no candidates.
    const next = await optimize(false);
    next.prune.bytesRemoved += first.prune.bytesRemoved;
    next.prune.oldVersionsRemoved += first.prune.oldVersionsRemoved;
    return next;
  });
}

/**
 * LanceDB can fail to add rows to a vector index when none of them has a vector: it looks for a
 * temporary file it did not write. The upkeep then runs again with one such row among them. That
 * write replaces the last version, which LanceDB keeps by itself only while it is the last. Reads
 * may be at it, so the second run deletes what was made before it at most.
 */
async function pastNoVectors(
  t: Lance.Table,
  cutoff: number,
  upkeep: (before: number) => Promise<Lance.OptimizeStats>,
): Promise<Optimized> {
  try {
    return optimized(await upkeep(cutoff));
  } catch (error) {
    if (!foundNoVectors(error)) throw error;
    const last = (await t.listVersions()).reduce((a, b) => (a.version > b.version ? a : b));
    for (const { columns } of await t.listIndices())
      if (columns[0]!.startsWith(VECTOR_COLUMN_PREFIX)) await touchVector(t, columns[0]!);
    return optimized(await upkeep(Math.min(cutoff, last.timestamp.getTime())));
  }
}

const optimized = ({ compaction, prune }: Lance.OptimizeStats): Optimized => ({
  merged: compaction.fragmentsRemoved > 0,
  deleted: prune.oldVersionsRemoved > 0 || prune.bytesRemoved > 0,
});

const foundNoVectors = (error: unknown) =>
  error instanceof Error && /Not found: .*[\\/]ivf_\d+\.lance/.test(error.message);

/** Writes one row again that has a vector, so the rows the index has yet to cover include one. */
async function touchVector(t: Lance.Table, column: string): Promise<void> {
  const [row] = await t
    .query()
    .where(`${column} IS NOT NULL`)
    .withRowId()
    .select(["key"])
    .limit(1)
    .toArray();
  if (row) await t.update({ where: `_rowid = ${row._rowid}`, valuesSql: { key: "key" } });
}

export const isConflict = (error: unknown) =>
  error instanceof Error &&
  /Retryable commit conflict|preempted by concurrent/i.test(error.message);

/**
 * The folder's upkeep lock as one call holds it, or nothing while that call gives it up. It is
 * never kept on the store: another call there would go on under a lock that is not its own.
 */
export interface Turn {
  held: Held | undefined;
  /** What the call has done so far. */
  did: UpkeepWork[];
}

/**
 * Deletes the versions made before `cutoff`, and merges no files. With `alone`, also the files that
 * no version names, which a write that was cut off leaves: the caller is then the only writer.
 */
export async function pruneTable(t: Lance.Table, cutoff: number, alone = false) {
  return pastNoVectors(t, cutoff, (before) =>
    t.optimize({
      cleanupOlderThan: new Date(before),
      deleteUnverified: alone,
      // No fragment is this small, so none is merged.
      compactionOptions: { targetRowsPerFragment: 1, maxSourceRows: 1 },
    }),
  );
}
