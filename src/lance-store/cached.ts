/** Finds rows of the vector cache by their key, and adds those it lacks. */
import { arrowTable } from "../arrow-table.ts";
import { checkDeadline } from "../deadline.ts";
import type { CacheRecord } from "../documents-table.ts";
import type * as Lance from "@lancedb/lancedb";
import { LanceIndexes } from "./indexes.ts";
import { merge, sqlList } from "./rows.ts";

type CacheKey = Omit<CacheRecord, "vec">;
const KEY = ["sha256", "view", "embedder"] as const;
const keyOf = ({ sha256, view, embedder }: CacheKey) => `${sha256}\0${view}\0${embedder}`;
/** The content alone: each has few rows, and a filter by embedder would go through most of its index. */
const contentWhere = (keys: { sha256: string }[]) =>
  `sha256 IN (${sqlList([...new Set(keys.map(({ sha256 }) => sha256))])})`;

export abstract class LanceCached extends LanceIndexes {
  /** The rows this program added to the cache since its upkeep last found few outside the indexes. */
  protected cacheAdded = 0;

  /** The rows of the cache that have these keys. */
  protected async cachedRows(t: Lance.Table, keys: CacheKey[]): Promise<CacheRecord[]> {
    const asked = new Map(keys.map((key) => [keyOf(key), key]));
    const { cached, version } = await this.readsOf("vectors", t);
    checkDeadline();
    // The names first: a filter reads every column it is asked for, for all rows outside an index.
    const ids = await cached.get(version, [...asked.keys()], async (unknown) => {
      const rows = await t
        .query()
        .where(contentWhere(unknown.map((key) => asked.get(key)!)))
        .select([...KEY])
        .withRowId()
        .toArray();
      return new Map(rows.map((row) => [keyOf(row), row._rowid as bigint]));
    });
    if (!ids.size) return [];
    checkDeadline();
    const columns = [...KEY, "vec"];
    const mine = (rows: CacheRecord[]) => rows.filter((row) => asked.has(keyOf(row)));
    let found = mine(
      await t
        .takeRowIds([...ids.values()])
        .select(columns)
        .toArray(),
    );
    // An upkeep in between moves rows, and an id that no longer stands is left out.
    if (found.length < ids.size) {
      checkDeadline();
      const where = contentWhere([...ids.keys()].map((key) => asked.get(key)!));
      found = mine(await t.query().where(where).select(columns).toArray());
    }
    return found.map(({ sha256, view, embedder, vec }) => ({
      sha256,
      view,
      embedder,
      vec: Float32Array.from(
        (vec as unknown as { toArray(): ArrayLike<number> }).toArray() as ArrayLike<number>,
      ),
    }));
  }

  /**
   * Adds these vectors to the cache, each key once. The caller holds the step lock, so nobody else
   * adds one between the lookup and the write. LanceDB's merge on the three columns of the key
   * would do both, but it uses no index and reads the keys of the whole cache. So it is used only
   * when a vector replaces another one, and then for all of them: the cache is written once.
   */
  protected async addCached(t: Lance.Table, records: CacheRecord[]): Promise<void> {
    const added = new Map(records.map((record) => [keyOf(record), record]));
    let replaces = false;
    for (const { vec, ...key } of await this.cachedRows(t, [...added.values()])) {
      const record = added.get(keyOf(key));
      if (!record) continue;
      const same =
        vec.length === record.vec.length && vec.every((n, i) => Object.is(n, record.vec[i]));
      if (same) added.delete(keyOf(key));
      else replaces = true;
    }
    if (!added.size) return;
    const data = await arrowTable(this.m.lancedb, [...added.values()], this.schemas("vectors"));
    if (replaces) await merge(t, [...KEY]).execute(data);
    else await t.add(data);
    this.cacheAdded += added.size;
    // Train on the first write. A cache write can outlive an interrupted indexing batch.
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    for (const column of this.scalarColumns("vectors"))
      if (!have.has(column)) await t.createIndex(column, { config: this.indexOf(column) });
  }
}
