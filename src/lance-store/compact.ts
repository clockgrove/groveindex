/** Merging a table's files and deleting its old versions. */
import { folderBytes } from "../durable.ts";
import { type Held } from "../ledger-lock.ts";
import type * as Lance from "@lancedb/lancedb";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { UpkeepWork } from "../telemetry.ts";
import type { Optimized } from "./work.ts";

/** The maximum live rows in one move of the documents table. */
export const FRAGMENT_ROWS = 8192;
/** At most a single row can be rewritten during an index or version step. */
export const NO_MERGE = { targetRowsPerFragment: 1, maxSourceRows: 1 };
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
): Promise<Optimized | false | undefined> {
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
  return mergeFiles(t, replacedBefore, lazily);
}

/**
 * A background merge competes with a save for disk and processors, and the copy has to
 * publish the rewritten files too. LanceDB makes tasks of up to just under three target
 * fragments, and one over the limit would stop every merge behind it.
 * An explicit optimization always takes all the tasks.
 */
export async function mergeFiles(t: Lance.Table, replacedBefore: number, background = false) {
  const result = await pastNoVectors(t, replacedBefore, (before) =>
    t.optimize({
      cleanupOlderThan: new Date(before),
      compactionOptions: {
        targetRowsPerFragment: FRAGMENT_ROWS,
        ...(background && { maxSourceRows: 3 * FRAGMENT_ROWS }),
      },
    }),
  );
  return result === false ? { merged: false, deleted: false, deferred: true } : optimized(result);
}

/**
 * LanceDB can fail to add rows to a vector index when none of them has a vector: it looks for a
 * temporary file it did not write or tries to train on zero vectors. A save can add another
 * such batch before the retry.
 * Return false when the step must wait for a later look.
 */
export async function pastNoVectors<T>(
  t: Lance.Table,
  cutoff: number,
  upkeep: (before: number) => Promise<T>,
  acquire?: Acquire,
): Promise<T | false> {
  for (let tries = 1; ; tries++) {
    try {
      return await upkeep(cutoff);
    } catch (error) {
      if (!foundNoVectors(error)) throw error;
      if (tries === 3) return false;
    }
    // A touch replaces the latest version, which a search may still be reading.
    if (cutoff > 0) {
      const last = (await t.listVersions()).reduce((a, b) => (a.version > b.version ? a : b));
      cutoff = Math.min(cutoff, last.timestamp.getTime());
    }
    let touched = false;
    for (const { columns } of await t.listIndices()) {
      const column = columns[0]!;
      if (!column.startsWith(VECTOR_COLUMN_PREFIX)) continue;
      const [row] = await t
        .query()
        .where(`${column} IS NOT NULL`)
        .withRowId()
        .select(["key"])
        .limit(1)
        .toArray();
      if (!row) continue;
      const held = await acquire?.();
      if (held === false) return false;
      try {
        await t.update({ where: `_rowid = ${row._rowid}`, valuesSql: { key: "key" } });
        touched = true;
      } finally {
        await held?.release();
      }
    }
    if (!touched) return false;
  }
}

type Acquire = () => Promise<{ release(): Promise<void> } | false>;

const optimized = ({ compaction, prune }: Lance.OptimizeStats): Optimized => ({
  merged: compaction.fragmentsRemoved > 0,
  deleted: prune.oldVersionsRemoved > 0 || prune.bytesRemoved > 0,
});

const foundNoVectors = (error: unknown) =>
  error instanceof Error &&
  /KMeans cannot train \d+ centroids with 0 vectors\b|Not found: .*[\\/]ivf_\d+\.lance/.test(
    error.message,
  );

export const isConflict = (error: unknown) =>
  error instanceof Error &&
  /Retryable commit conflict|preempted by concurrent|too many concurrent writers/i.test(
    error.message,
  );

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
export async function pruneTable(t: Lance.Table, cutoff: number, alone = false, acquire?: Acquire) {
  const result = await pastNoVectors(
    t,
    cutoff,
    (before) =>
      t.optimize({
        cleanupOlderThan: new Date(before),
        deleteUnverified: alone,
        compactionOptions: NO_MERGE,
      }),
    acquire,
  );
  return result === false ? false : optimized(result);
}
