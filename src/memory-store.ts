import { PictureSample } from "./picture-sample.ts";
import { tellingWords } from "./common-words.ts";
import { plainWords, queryText } from "./portable.ts";
import { cachePrefix, cosine } from "./embedder.ts";
import type {
  BuiltFrom,
  CachedVector,
  CollectionRecord,
  JobRecord,
  EmbedderRecord,
  FilterTerm,
  Hit,
  Row,
  Scalar,
  SourceRow,
  Store,
  StoreQuery,
} from "./store.ts";
import { FIXED_COLUMNS, resetOriginPaths } from "./store.ts";
import { meetsTerm } from "./where.ts";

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

const matches = (row: Row, t: FilterTerm): boolean => meetsTerm(valueOf(row, t.field), t);

// Text in Chinese, Japanese or Thai has no spaces between its words.
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const words = (s: string): string[] =>
  [...segmenter.segment(plainWords(s).toLowerCase())]
    .filter((part) => part.isWordLike)
    .map((part) => part.segment);

/** An exact in-memory store: flat cosine search, term-count full text. For tests and tiny collections. */
export class MemoryStore implements Store {
  readonly pendingHashes: NonNullable<Store["pendingHashes"]> = new WeakMap();
  private rows = new Map<string, Row>();
  private built = new Map<string, BuiltFrom>();
  private sourceRows = new Map<string, SourceRow>();
  private vectors = new Map<string, Float32Array>();
  private jobLedger = new Map<string, JobRecord>();
  private records: EmbedderRecord[] = [];

  async ready(): Promise<boolean> {
    return true;
  }

  async format(): Promise<undefined> {
    return undefined;
  }

  async embedders(): Promise<EmbedderRecord[]> {
    return this.records.map((r) => ({ ...r }));
  }

  async recordEmbedders(records: EmbedderRecord[]): Promise<void> {
    this.records = records.map((r) => ({ ...r }));
  }

  private samples = new Map<string, Float32Array[]>();

  async pictureSample(space: string, tree?: string) {
    const key = JSON.stringify([space, tree]);
    const held = this.samples.get(key);
    if (held) return held;
    const sample = new PictureSample();
    for (const row of this.rows.values()) {
      if (
        (tree === undefined || row.tree === tree) &&
        (row.viewKind === "image" || row.viewKind === "video") &&
        row.vectors[space]
      )
        sample.add(row.key);
    }
    const vectors = sample.keys().map((k) => this.rows.get(k)!.vectors[space]!);
    this.samples.set(key, vectors);
    return vectors;
  }

  async upsert(rows: Row[]): Promise<void> {
    this.samples.clear();
    for (const r of rows) this.rows.set(r.key, structuredClone(r));
  }

  async remove(keys: string[]): Promise<void> {
    this.samples.clear();
    for (const k of keys) this.rows.delete(k);
  }

  async removePaths(tree: string, paths: string[]): Promise<void> {
    this.samples.clear();
    const gone = new Set(paths);
    for (const [k, r] of this.rows) if (r.tree === tree && gone.has(r.path)) this.rows.delete(k);
  }

  async replacePaths(tree: string, paths: string[], rows: Row[]): Promise<void> {
    await this.removePaths(tree, paths);
    await this.upsert(rows);
  }

  async *scan(filter: FilterTerm[]): AsyncIterable<Hit[]> {
    let page: Hit[] = [];
    for (const row of this.rows.values()) {
      if (!filter.every((t) => matches(row, t))) continue;
      page.push({ row, score: 0 });
      if (page.length === 256) {
        yield page;
        page = [];
      }
    }
    if (page.length) yield page;
  }

  async query(q: StoreQuery): Promise<Hit[]> {
    const text = q.text === undefined ? undefined : queryText(q.text);
    const terms = text && words([...text.phrases, tellingWords(text.words)].join(" "));
    const phrases = text?.phrases.map((p) => ` ${words(p).join(" ")} `) ?? [];
    const hits: Hit[] = [];
    const trim = () => {
      hits.sort((a, b) => {
        return b.score - a.score || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0);
      });
      if (hits.length > q.limit) hits.length = q.limit;
    };
    for (const row of this.rows.values()) {
      if (q.kinds && !q.kinds.includes(row.viewKind)) continue;
      if (q.filter && !q.filter.every((t) => matches(row, t))) continue;
      let score = 0;
      if (q.vector) {
        const v = row.vectors[q.vector.space];
        if (!v) continue;
        score = cosine(v, q.vector.value);
      } else if (terms) {
        const have = words(row.searchText ?? row.text ?? "");
        if (!phrases.every((p) => ` ${have.join(" ")} `.includes(p))) continue;
        score = terms.filter((t) => have.includes(t)).length / (terms.length || 1);
        if (!score) continue;
      }
      hits.push({ row, score });
      if (hits.length >= q.limit + 256) trim();
    }
    trim();
    return hits;
  }

  async clearBuiltFrom(tree: string): Promise<void> {
    this.built.delete(tree);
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
    yield* this.paths(this.sourceRows.values(), tree, origin);
  }

  private async *paths(
    rows: Iterable<Row | SourceRow>,
    tree: string,
    origin?: string,
  ): AsyncIterable<string[]> {
    let page: string[] = [];
    for (const row of rows) {
      if (
        row.tree !== tree ||
        (origin !== undefined && (!("origin" in row) || row.origin !== origin))
      )
        continue;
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
    this.samples.clear();
    this.rows.clear();
    this.built.clear();
    this.sourceRows.clear();
    this.records = [];
    if (!o.keepVectors) {
      this.vectors.clear();
      this.jobLedger.clear();
    }
  }

  async resetOrigin(tree: string, origin: string, o: { keepVectors: boolean }): Promise<void> {
    return resetOriginPaths(
      this,
      tree,
      origin,
      this.paths(this.rows.values(), tree),
      async (paths) =>
        new Set(
          (await this.sourcesByPaths(tree, paths))
            .filter((s) => s.origin !== origin)
            .map((s) => s.path),
        ),
      () => this.clearBuild(tree, o),
    );
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    this.samples.clear();
    for (const [k, r] of this.rows) if (r.tree === tree) this.rows.delete(k);
    for (const [k, r] of this.sourceRows) if (r.tree === tree) this.sourceRows.delete(k);
    await this.clearBuild(tree, o);
  }

  private async clearBuild(tree: string, o: { keepVectors: boolean }): Promise<void> {
    await this.clearBuiltFrom(tree);
    if (!o.keepVectors)
      for (const held of [this.vectors, this.jobLedger])
        for (const key of held.keys()) if (key.startsWith(cachePrefix(tree))) held.delete(key);
  }

  async optimize(): Promise<void> {}
}
