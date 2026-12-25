/** The vector cache, and the jobs that a vendor works on. */
import { type CacheRecord } from "../documents-table.ts";
import type { CachedVector, JobRecord } from "../store.ts";
import { LOOKUP_ROWS } from "./compact.ts";
import { LanceQueueFiles } from "./queue-files.ts";

const cacheRecords = (embedder: string, vectors: CachedVector[]): CacheRecord[] =>
  vectors.map(({ sha256, view, vec }) => ({ sha256, view, embedder, vec }));

export abstract class LanceCache extends LanceQueueFiles {
  async cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]> {
    const t = keys.length ? await this.table("vectors", "read") : undefined;
    if (!t) return [];
    const rows = await this.cachedRows(
      t,
      keys.map(({ sha256, view }) => ({ sha256, view, embedder })),
    );
    return rows.map(({ sha256, view, vec }) => ({ sha256, view, vec }));
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.cacheTogether(new Map([[embedder, vectors]]));
  }

  /** As `cacheVectors` for several embedders, in one write. */
  async cacheTogether(vectors: Map<string, CachedVector[]>): Promise<void> {
    await this.writeCache([...vectors].flatMap(([embedder, made]) => cacheRecords(embedder, made)));
    // A long document fills the cache long before a commit, and so does a change of embedders. An
    // open save is followed by the upkeep anyway. A program's first upkeep deletes files that no
    // version names, so none starts here beside a write that does not hold the step lock.
    if (this.cacheAdded > LOOKUP_ROWS && this.slot && !this.pending) this.upkeepSoon();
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
