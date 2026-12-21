import { cosine } from "./embedder.ts";
import type {
  BuiltFrom,
  CachedVector,
  CollectionRecord,
  JobRecord,
  EmbedderRecord,
  Fields,
  FilterTerm,
  Hit,
  Row,
  Scalar,
  SourceRow,
  Store,
  StoreQuery,
} from "./store.ts";
import { FIXED_COLUMNS } from "./store.ts";

const FIXED = FIXED_COLUMNS.filter(
  (c) =>
    c !== "fields" &&
    c !== "viewKind" &&
    c !== "viewAnchor" &&
    c !== "provenance" &&
    c !== "metadata",
) as readonly string[];

function valueOf(row: Row, field: string): unknown {
  return FIXED.includes(field)
    ? (row as unknown as Record<string, unknown>)[field]
    : row.fields[field];
}

function matches(row: Row, t: FilterTerm, fields: Fields): boolean {
  const v = valueOf(row, t.field);
  if (t.op === "has") return Array.isArray(v) && v.includes(String(t.value));
  if (t.op === "in") return v !== undefined && t.value.includes(v as Scalar);
  if (fields[t.field] === "number" && v === undefined) return false;
  switch (t.op) {
    case "=":
      return v === t.value;
    case "!=":
      return v !== t.value;
    case "<":
      return v !== undefined && (v as string | number) < t.value;
    case "<=":
      return v !== undefined && (v as string | number) <= t.value;
    case ">=":
      return v !== undefined && (v as string | number) >= t.value;
    case ">":
      return v !== undefined && (v as string | number) > t.value;
  }
}

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** An exact in-memory store: flat cosine search, term-count full text. For tests and tiny collections. */
export class MemoryStore implements Store {
  readonly pendingHashes: NonNullable<Store["pendingHashes"]> = new WeakMap();
  private rows = new Map<string, Row>();
  private built = new Map<string, BuiltFrom>();
  private sourceRows = new Map<string, SourceRow>();
  private vectors = new Map<string, Float32Array>();
  private jobLedger = new Map<string, JobRecord>();
  private records: EmbedderRecord[] = [];
  private readonly fields: Fields;

  constructor(fields: Fields = {}) {
    this.fields = fields;
  }

  async embedders(): Promise<EmbedderRecord[]> {
    return this.records.map((r) => ({ ...r }));
  }

  async recordEmbedders(records: EmbedderRecord[]): Promise<void> {
    this.records = records.map((r) => ({ ...r }));
  }

  async upsert(rows: Row[]): Promise<void> {
    for (const r of rows) this.rows.set(r.key, structuredClone(r));
  }

  async remove(keys: string[]): Promise<void> {
    for (const k of keys) this.rows.delete(k);
  }

  async removePaths(tree: string, paths: string[]): Promise<void> {
    const gone = new Set(paths);
    for (const [k, r] of this.rows) if (r.tree === tree && gone.has(r.path)) this.rows.delete(k);
  }

  async query(q: StoreQuery): Promise<Hit[]> {
    const rows = [...this.rows.values()]
      .filter((r) => !q.kinds || q.kinds.includes(r.viewKind))
      .filter((r) => (q.filter ?? []).every((t) => matches(r, t, this.fields)))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let hits: Hit[];
    if (q.vector) {
      const { space, value } = q.vector;
      hits = rows.flatMap((row) => {
        const v = row.vectors[space];
        return v ? [{ row, score: cosine(v, value) }] : [];
      });
    } else if (q.text !== undefined) {
      const terms = words(q.text);
      hits = rows
        .map((row) => {
          const have = words(row.searchText ?? row.text ?? "");
          return { row, score: terms.filter((t) => have.includes(t)).length / (terms.length || 1) };
        })
        .filter((h) => h.score > 0);
    } else {
      hits = rows.map((row) => ({ row, score: 0 }));
    }
    // Array.prototype.sort is stable, so ties keep key order.
    if (q.vector || q.text !== undefined) hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, q.limit);
  }

  async recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void> {
    this.built.set(tree, built);
  }

  async collections(): Promise<CollectionRecord[]> {
    const names = new Set<string>(this.built.keys());
    for (const r of this.rows.values()) names.add(r.tree);
    const documents = new Map<string, number>();
    for (const s of this.sourceRows.values()) {
      names.add(s.tree);
      documents.set(s.tree, (documents.get(s.tree) ?? 0) + 1);
    }
    return [...names]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((name) => ({
        name,
        documents: documents.get(name) ?? 0,
        builtFrom: this.built.has(name) ? { ...(this.built.get(name) as BuiltFrom) } : null,
      }));
  }

  async builtFrom(tree: string): Promise<BuiltFrom | undefined> {
    return this.built.get(tree);
  }

  async sources(tree: string): Promise<SourceRow[]> {
    return [...this.sourceRows.values()].filter((s) => s.tree === tree).map((s) => ({ ...s }));
  }

  async sourcesByPaths(tree: string, paths: string[]): Promise<SourceRow[]> {
    return [...new Set(paths)].flatMap((path) => {
      const row = this.sourceRows.get(`${tree}\0${path}`);
      return row ? [{ ...row }] : [];
    });
  }

  async *sourcePaths(tree: string, origin: string): AsyncIterable<string[]> {
    let page: string[] = [];
    for (const row of this.sourceRows.values()) {
      if (row.tree !== tree || row.origin !== origin) continue;
      page.push(row.path);
      if (page.length === 256) {
        yield page;
        page = [];
      }
    }
    if (page.length) yield page;
  }

  async putSources(rows: SourceRow[]): Promise<void> {
    for (const r of rows) this.sourceRows.set(`${r.tree}\0${r.path}`, { ...r });
  }

  async removeSources(tree: string, paths: string[]): Promise<void> {
    for (const p of paths) this.sourceRows.delete(`${tree}\0${p}`);
  }

  async cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]> {
    return keys.flatMap(({ sha256, view }) => {
      const vec = this.vectors.get(`${embedder}\0${sha256}\0${view}`);
      return vec ? [{ sha256, view, vec }] : [];
    });
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    for (const v of vectors) this.vectors.set(`${embedder}\0${v.sha256}\0${v.view}`, v.vec);
  }

  async jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]> {
    return keys.flatMap(({ sha256, view }) => {
      const j = this.jobLedger.get(`${embedder}\0${sha256}\0${view}`);
      return j ? [structuredClone(j)] : [];
    });
  }

  async recordJobs(embedder: string, jobs: JobRecord[]): Promise<void> {
    for (const j of jobs)
      this.jobLedger.set(`${embedder}\0${j.sha256}\0${j.view}`, structuredClone(j));
  }

  async removeJobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<void> {
    for (const { sha256, view } of keys) this.jobLedger.delete(`${embedder}\0${sha256}\0${view}`);
  }

  async reset(o: { keepVectors: boolean }): Promise<void> {
    this.rows.clear();
    this.built.clear();
    this.sourceRows.clear();
    this.records = [];
    if (!o.keepVectors) {
      this.vectors.clear();
      this.jobLedger.clear();
    }
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    for (const [k, r] of this.rows) if (r.tree === tree) this.rows.delete(k);
    for (const [k, r] of this.sourceRows) if (r.tree === tree) this.sourceRows.delete(k);
    this.built.delete(tree);
    if (!o.keepVectors) {
      this.vectors.clear();
      this.jobLedger.clear();
    }
  }

  async optimize(): Promise<void> {}
}
