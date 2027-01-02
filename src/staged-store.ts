import type { CachedVector, JobRecord, Row, SourceRow, Store } from "./store.ts";

type VectorKey = { sha256: string; view: string };
const keyOf = (v: VectorKey) => `${v.sha256}\0${v.view}`;

/** One document's writes, held until the writer publishes them. */
export interface StagedWrites {
  rows: Row[];
  source?: SourceRow;
  /** New cached vectors, by embedder key and then content. */
  vectors: Map<string, Map<string, CachedVector>>;
}

/**
 * A view of a store that reads through and keeps writes in memory, so a document can be converted
 * and embedded without the writer. Only a vendor job's record goes to the store at once, in the
 * ledger: a job already submitted is polled after a crash, never sent again. The vectors of a
 * settled one go with it through `write`, which holds the step lock: they are written to a table,
 * where an erasure deletes the files that no version names yet.
 */
export function stagedStore(
  base: Store,
  write: (work: () => Promise<void>) => Promise<void>,
): { store: Store; staged: StagedWrites } {
  const staged: StagedWrites = { rows: [], vectors: new Map() };
  const refuse = () => Promise.reject(new Error("A staged store holds one document's writes."));
  const none = async () => {};
  // A settled job's vectors reach the cache with its record, so a crash cannot pay for them again.
  const keep = async (embedder: string, jobs: VectorKey[]) => {
    const made = [...(staged.vectors.get(embedder)?.values() ?? [])].filter((v) =>
      jobs.some(
        (job) =>
          job.sha256 === v.sha256 && (v.view === job.view || v.view.startsWith(`${job.view}#s`)),
      ),
    );
    if (made.length) await write(() => base.cacheVectors(embedder, made));
  };
  const store: Store = {
    format: () => base.format(),
    collections: () => base.collections(),
    embedders: () => base.embedders(),
    builtFrom: (tree) => base.builtFrom(tree),
    query: (q) => base.query(q),
    ...(base.names && { names: base.names.bind(base) }),
    ...(base.topScore && { topScore: base.topScore.bind(base) }),
    sources: (tree) => base.sources(tree),
    ...(base.hasOthers && { hasOthers: base.hasOthers.bind(base) }),
    ...(base.pictureSample && { pictureSample: base.pictureSample.bind(base) }),
    ...(base.mayHold && { mayHold: base.mayHold.bind(base) }),
    ...(base.sourcesByPaths && { sourcesByPaths: base.sourcesByPaths.bind(base) }),
    // The writer records the embedders and optimizes when it publishes.
    recordEmbedders: none,
    optimize: none,
    async removePaths(_tree, paths) {
      const gone = new Set(paths);
      staged.rows = staged.rows.filter((row) => !gone.has(row.path));
    },
    async upsert(rows) {
      staged.rows.push(...rows);
    },
    async replacePaths(tree, paths, rows) {
      await store.removePaths(tree, paths);
      await store.upsert(rows);
    },
    async putSources(rows) {
      staged.source = rows.at(-1);
    },
    async cachedVectors(embedder, keys) {
      const mine = staged.vectors.get(embedder);
      const held = keys.flatMap((k) => mine?.get(keyOf(k)) ?? []);
      const known = new Set(held.map(keyOf));
      const rest = keys.filter((k) => !known.has(keyOf(k)));
      return rest.length ? [...held, ...(await base.cachedVectors(embedder, rest))] : held;
    },
    async cacheVectors(embedder, vectors) {
      const mine = staged.vectors.get(embedder) ?? new Map<string, CachedVector>();
      for (const v of vectors) mine.set(keyOf(v), v);
      staged.vectors.set(embedder, mine);
    },
    jobs: (embedder, keys) => base.jobs(embedder, keys),
    async recordJobs(embedder, jobs: JobRecord[]) {
      await keep(
        embedder,
        jobs.filter((job) => job.segments),
      );
      await base.recordJobs(embedder, jobs);
    },
    async removeJobs(embedder, keys) {
      await keep(embedder, keys);
      await base.removeJobs(embedder, keys);
    },
    recordBuiltFrom: refuse,
    remove: refuse,
    removeSources: refuse,
    reset: refuse,
    resetTree: refuse,
  };
  return { store, staged };
}
