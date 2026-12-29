/** The indexes of the documents table, and when they are due. */
import type * as Lance from "@lancedb/lancedb";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import { behind, NO_MERGE } from "./compact.ts";
import { vectorsBehind } from "./work.ts";
import { LanceReads } from "./reads.ts";

/**
 * How the text index splits and matches words. Written out in full so an upgrade of LanceDB keeps it;
 * an index keeps what it was built with. `icu` finds words in text without spaces. It reads text
 * without punctuation (`plainWords`). Common words stay in, so that "the who" finds something.
 */
const FULL_TEXT = {
  withPosition: true,
  baseTokenizer: "icu",
  language: "English",
  maxTokenLength: 40,
  lowercase: true,
  stem: true,
  removeStopWords: false,
  asciiFolding: true,
  blockSize: 128,
} satisfies Partial<Lance.FtsOptions>;

/**
 * The vectors a column holds before it gets a vector index. A search compares fewer than this one
 * by one, which is as fast.
 */
const VECTOR_INDEX_ROWS = 10_000;

/** Each write to a folder adds a part to a vector index. A search reads them all, so past this many it is built again. */
const INDEX_PARTS = 32;

/**
 * The rows that may wait outside a folder's text index. A search compares them one by one, so
 * they are found all the same; past this many the upkeep takes them in. Each one costs a search of
 * three words about 0.12 ms of a processor, and taking 500 in costs what 2 to 7 such searches do.
 */
const UNINDEXED_ROWS = 500;
/**
 * In a large table this share of its rows may wait: taking rows in writes the text index and those
 * of the fields whole, so a fixed number would write them more often the larger they are.
 */
const UNINDEXED_SHARE = 0.005;

export function waitingLimit(stats: { numIndexedRows: number; numUnindexedRows: number }) {
  return Math.max(
    UNINDEXED_ROWS,
    UNINDEXED_SHARE * (stats.numIndexedRows + stats.numUnindexedRows),
  );
}

/** The index of a space's vectors. */
export const vectorIndexOf = ({ Index }: typeof Lance): Lance.Index =>
  Index.ivfRq({ distanceType: "cosine", numBits: 5 });

export function indexFor(lance: typeof Lance, column: string): Lance.Index {
  const { Index } = lance;
  if (column === "_searchText") return Index.fts(FULL_TEXT);
  if (column === "_row") return Index.bitmap();
  return column.startsWith(VECTOR_COLUMN_PREFIX) ? vectorIndexOf(lance) : Index.btree();
}

const hasVector = async (table: Lance.Table, column: string) =>
  (
    await table
      .query()
      .where(`array_element(${column}, 1) IS NOT NULL`)
      .select(["key"])
      .limit(1)
      .toArray()
  ).length > 0;

export async function updateIndexes(lance: typeof Lance, table: Lance.Table, column?: string) {
  // Between ranges, bring in just the rows outside the indexes. Only the
  // final replacement must discard every previous index entry.
  if (column === "--refresh") {
    // Only the parent can take the step lock to recover a vectorless batch.
    await table.optimize({
      cleanupOlderThan: new Date(0),
      compactionOptions: NO_MERGE,
    });
    return;
  }
  if (column) return table.createIndex(column, { config: indexFor(lance, column), replace: true });
  for (const { name, columns } of await table.listIndices()) {
    const field = columns[0]!;
    // Erasure must discard the old index even when there is nothing left to train on.
    if (field.startsWith(VECTOR_COLUMN_PREFIX) && !(await hasVector(table, field)))
      await table.dropIndex(name);
    else await table.createIndex(field, { config: indexFor(lance, field), replace: true });
  }
}

export abstract class LanceIndexes extends LanceReads {
  protected vectorIndex(): Lance.Index {
    return vectorIndexOf(this.m.lancedb);
  }

  /** The vector columns of the rows that are due an index: a first one, or one built again. */
  protected async vectorsDue(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const least = VECTOR_INDEX_ROWS;
    if ((await this.countParts(t)) < least) return [];
    const indices = await t.listIndices();
    const due: string[] = [];
    for (const { column } of layout.spaces) {
      const index = indices.find((i) => i.columns.includes(column));
      const stats = index && (await t.indexStats(index.name));
      if (
        stats
          ? ((stats.numIndices ?? 1) > INDEX_PARTS && (await hasVector(t, column))) ||
            (behind(stats) &&
              behind({ ...stats, numUnindexedRows: await vectorsBehind(t, column, stats) }))
          : // `IS NOT NULL` on the column itself takes seconds once some rows have no vector.
            (await vectorsBehind(t, column)) >= least
      )
        due.push(column);
    }
    return due;
  }

  protected async textStats(t: Lance.Table) {
    const text = (await t.listIndices()).find(({ columns }) => columns[0] === "_searchText");
    return text && t.indexStats(text.name);
  }

  /** The documents table when rows outside its text index are about to slow searches. */
  protected async behindIndex(): Promise<Lance.Table | undefined> {
    const t = await this.table(this.layout.rowsName, "read");
    const stats = t && (await this.textStats(t));
    if (!stats) return undefined;
    return stats.numUnindexedRows > waitingLimit(stats) ? t : undefined;
  }

  protected indexOf(column: string): Lance.Index {
    return indexFor(this.m.lancedb, column);
  }
}
