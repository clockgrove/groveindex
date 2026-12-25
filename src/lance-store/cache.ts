/** The vector cache, and the jobs that a vendor works on. */
import { type CacheRecord } from "../documents-table.ts";
import { checkDeadline } from "../deadline.ts";
import type { CachedVector, JobRecord } from "../store.ts";
import { sqlList, sqlString } from "./rows.ts";
import { LanceQueueFiles } from "./queue-files.ts";

const cacheRecords = (embedder: string, vectors: CachedVector[]): CacheRecord[] =>
  vectors.map(({ sha256, view, vec }) => ({ sha256, view, embedder, vec }));

export abstract class LanceCache extends LanceQueueFiles {
  async cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]> {
    if (keys.length === 0) return [];
    const wanted = new Set(keys.map((k) => `${k.sha256}\0${k.view}`));
    const shas = [...new Set(keys.map((k) => k.sha256))];
    const t = await this.table("vectors", "read");
    if (!t) return [];
    checkDeadline();
    const where = `embedder = ${sqlString(embedder)} AND sha256 IN (${sqlList(shas)})`;
    const asked = (o: Record<string, unknown>) => wanted.has(`${o.sha256}\0${o.view}`);
    // The names first: a filter reads every column it is asked for, for all rows outside an index.
    const names = await t.query().where(where).select(["sha256", "view"]).withRowId().toArray();
    const ids = names.filter(asked).map((o) => o._rowid as bigint);
    if (!ids.length) return [];
    checkDeadline();
    const columns = ["sha256", "view", "vec"];
    let found: Record<string, unknown>[] = await t.takeRowIds(ids).select(columns).toArray();
    // A merge in between moves rows, and an id that no longer stands is left out.
    if (found.length < ids.length) {
      checkDeadline();
      found = (await t.query().where(where).select(columns).toArray()).filter(asked);
    }
    return found.map((o) => ({
      sha256: o.sha256 as string,
      view: o.view as string,
      vec: Float32Array.from(
        (o.vec as { toArray(): ArrayLike<number> }).toArray() as ArrayLike<number>,
      ),
    }));
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.mergeInto("vectors", cacheRecords(embedder, vectors));
  }

  /** As `cacheVectors`, at the same time as the commit of the open save, which writes their rows. */
  async cacheWithSave(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.change((changes) => {
      changes.vectors.push(...cacheRecords(embedder, vectors));
    });
  }

  async jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]> {
    if (keys.length === 0) return [];
    return (await this.ledger())?.vendorJobs(embedder, keys) ?? [];
  }

  async recordJobs(embedder: string, jobs: JobRecord[]): Promise<void> {
    if (jobs.length === 0) return;
    return (await this.ledger(true)).recordVendorJobs(embedder, jobs);
  }

  async removeJobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<void> {
    if (keys.length === 0) return;
    return (await this.ledger())?.removeVendorJobs(embedder, keys);
  }
}
