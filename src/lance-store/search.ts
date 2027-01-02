/** Searches by words and by vectors, and ranks what they find. */
import { checkDeadline } from "../deadline.ts";
import type * as Lance from "@lancedb/lancedb";
import { PictureSample } from "../picture-sample.ts";
import { tellingWords } from "../common-words.ts";
import { plainWords, queryText } from "../portable.ts";
import { type ViewKind } from "../source.ts";
import { type FilterTerm } from "../store.ts";
import { compileFilter } from "../where.ts";
import type { Hit, StoreQuery } from "../store.ts";
import { indexCacheLimit } from "./session.ts";
import { NAME_COLUMNS } from "./reads.ts";
import { sqlList, sqlString } from "./rows.ts";
import { LanceCache } from "./cache.ts";

const byKey = (a: { key: string }, b: { key: string }): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** How many parts one level of a search holds. LanceDB goes one call deeper for each. */
const TOGETHER = 16;

/**
 * A search for these words. Each quoted run is a phrase every match must hold, and the other
 * words raise its score. Undefined when there is no word to look for.
 */
function fullText(text: string, lancedb: typeof Lance): Lance.FullTextQuery | undefined {
  const { phrases, words: rest } = queryText(text);
  const { BooleanQuery, MatchQuery, Occur, PhraseQuery } = lancedb;
  const told = tellingWords(rest);
  const words = told ? new MatchQuery(told, "_searchText") : undefined;
  if (phrases.length === 0) return words;
  const all = (parts: Lance.FullTextQuery[]) =>
    parts.map((part): [Lance.Occur, Lance.FullTextQuery] => [Occur.Must, part]);
  let parts: Lance.FullTextQuery[] = phrases.map(
    (p) => new PhraseQuery(plainWords(p), "_searchText"),
  );
  // Groups of groups score the same as one long list.
  while (parts.length > TOGETHER)
    parts = Array.from(
      { length: Math.ceil(parts.length / TOGETHER) },
      (_, n) => new BooleanQuery(all(parts.slice(n * TOGETHER, (n + 1) * TOGETHER))),
    );
  return new BooleanQuery([
    ...all(parts),
    ...(words ? [[Occur.Should, words] as [Lance.Occur, Lance.FullTextQuery]] : []),
  ]);
}
/**
 * How many times the limit a search through a vector index takes from it, to compare again by their
 * whole vectors. The index holds each vector in a few bits, which alone would misplace some and
 * give no true score. With 3, a search found at least 99.85% of the same first rows as comparing
 * every vector in each case of docs/bench.md (Vector index), text questions against image vectors
 * included; 2 lost a few among near copies of one text.
 */
const REFINE_FACTOR = 3;
/**
 * The fewest rows a search through a vector index compares again by their whole vectors, however
 * few it asks for: the index's estimate skips a true row now and then, and the more rows it is
 * asked for, the less often.
 */
const LEAST_REFINED = 100;

/** How many names are read at first of rows that score the same: what one ranking reads at most, and one. */
const TIED_ROWS = 10_001;

/** Whether a filter names the rows it wants, so few that comparing each is fastest. */
const named = (filter: FilterTerm[] = []) =>
  filter.some(
    ({ field, op }) => ["id", "key", "sha256"].includes(field) && (op === "=" || op === "in"),
  );

/** Whether searches leave the vector indexes out, which measures what the indexes save. */
const exact = () => process.env.GROVEINDEX_EXACT_VECTORS === "true";

export abstract class LanceSearch extends LanceCache {
  // Defined by the subjects that build on this one.
  protected abstract prove(): Promise<void>;

  async warm(signal?: AbortSignal): Promise<void> {
    if (this.unproven) await this.prove();
    for (const name of [this.layout.rowsName, "vectors"]) {
      checkDeadline();
      signal?.throwIfAborted();
      await this.table(name, "read");
    }
    // Only a faster start: a search reads what is missing itself, and says so if it cannot.
    await this.prewarm().catch(() => {});
  }

  /** The files of the indexes a search ranks with, when they were last loaded. */
  indexBytes?: { text: number; vectors: number };

  /**
   * Loads the indexes a search ranks with into LanceDB's cache, the text's first. One that does not
   * fit beside those before it is left out, as loading it would push them out again.
   */
  private async prewarm(): Promise<void> {
    const name = this.layout.rowsName;
    if (!(await this.table(name, "read"))) return;
    // Its own handle: a write moves or closes the shared one.
    const t = await (await this.connection()).openTable(name);
    try {
      const vectors = this.layout.spaces.map((s) => s.column);
      const indices = (await t.listIndices()).filter(
        ({ columns: [column] }) => column === "_searchText" || vectors.includes(column!),
      );
      const text = ({ columns }: Lance.IndexConfig) => columns[0] === "_searchText";
      const bytes = (of: Lance.IndexConfig[]) => of.reduce((n, i) => n + (i.sizeBytes ?? 0), 0);
      this.indexBytes = {
        text: bytes(indices.filter(text)),
        vectors: bytes(indices.filter((i) => !text(i))),
      };
      let left = indexCacheLimit();
      for (const index of indices.sort((a, b) => Number(text(b)) - Number(text(a)))) {
        const size = index.sizeBytes ?? 0;
        if (size > left) continue;
        left -= size;
        checkDeadline();
        await t.prewarmIndex(index.name);
      }
    } finally {
      t.close();
    }
  }

  async query(q: StoreQuery): Promise<Hit[]> {
    if (q.kinds?.length === 0) return [];
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return [];
    const missing = await this.missing(t);
    const columns = q.names
      ? [...NAME_COLUMNS, ...(q.fields ?? []).filter((name) => !missing.includes(name))]
      : this.columns(missing, q);
    const where = [
      q.kinds ? `viewKind IN (${sqlList(q.kinds)})` : undefined,
      compileFilter(q.filter ?? [], this.layout.fields, missing),
    ]
      .filter((w) => w !== undefined)
      .join(" AND ");
    let hits: Hit[];
    if (q.vector) {
      // Rows outside a vector index, or all of them without one, are compared one by one.
      const space = this.layout.spaces.find((s) => s.id === q.vector?.space);
      if (!space) return [];
      let vq = t
        .vectorSearch(Array.from(q.vector.value))
        .column(space.column)
        .distanceType("cosine")
        .select([...columns, "_distance"])
        .limit(q.limit);
      if (exact() || named(q.filter)) vq = vq.bypassVectorIndex();
      // Every group of the index, so a filter whose matches lie together loses none of them.
      else
        vq = vq
          .searchEffort(1)
          .refineFactor(Math.max(REFINE_FACTOR, Math.ceil(LEAST_REFINED / q.limit)));
      if (where) vq = vq.where(where);
      const found = (await vq.toArray()) as Record<string, unknown>[];
      hits = found.map((o) => ({ row: this.toRow(o), score: 1 - (o._distance as number) }));
    } else if (q.text !== undefined) {
      const found = await this.best(t, q.text, where, [...columns, "_score"], q.limit);
      hits = found.map((o) => ({ row: this.toRow(o), score: o._score as number }));
    } else {
      hits = [];
      const first = () => {
        hits.sort((a, b) => byKey(a.row, b.row));
        if (hits.length > q.limit) hits.length = q.limit;
      };
      for await (const page of this.scanRows(t, where, q)) {
        hits.push(...page);
        if (hits.length > 2 * q.limit + 1024) first();
      }
      first();
      return hits;
    }
    // Ties break by key, so equal stores answer in equal order.
    return hits.sort((a, b) => b.score - a.score || byKey(a.row, b.row));
  }

  /**
   * The rows that match the text best, equal scores by key. LanceDB takes any of the rows that
   * score the same at its limit, so when some are left there, they are read too: up to
   * `TIED_ROWS`, and past that only those whose key can still be among the first.
   */
  private async best(
    t: Lance.Table,
    text: string,
    where: string,
    columns: string[],
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    type Found = Record<string, unknown> & { key: string; _score: number };
    let above: Found[] = [];
    let last: string | undefined;
    for (let size = limit + 1; ; size = Math.max(TIED_ROWS, size * 4)) {
      const near = last === undefined ? [] : [`key <= ${sqlString(last)}`];
      const within = [...(where ? [`(${where})`] : []), ...near].join(" AND ");
      const found = (await this.matching(t, text, within, columns, size)) as Found[];
      const rows = new Map([...above, ...found].map((row) => [row.key, row]));
      const best = [...rows.values()]
        .sort((a, b) => b._score - a._score || byKey(a, b))
        .slice(0, limit);
      const cut = found.reduce((least, row) => Math.min(least, row._score), Infinity);
      if (found.length < size || cut < best.at(-1)!._score) return best;
      if (size < TIED_ROWS) continue;
      above = best.filter((row) => row._score > cut);
      last = best.at(-1)!.key;
    }
  }

  /** The rows that match the text best, any of those that score the same at the limit. */
  private async matching(
    t: Lance.Table,
    text: string,
    where: string | undefined,
    columns: string[],
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const search = fullText(text, this.m.lancedb);
    if (search === undefined) return [];
    checkDeadline();
    const query = t.query().fullTextSearch(search).select(columns).limit(limit);
    return (where ? query.where(where) : query).toArray();
  }

  /** Reads no row: a search asks this for each of its words. */
  async topScore(text: string, filter: FilterTerm[]): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return 0;
    const where = compileFilter(filter, this.layout.fields, await this.missing(t));
    const [best] = await this.matching(t, text, where, ["_score"], 1);
    return (best?._score as number | undefined) ?? 0;
  }

  private held?: {
    table: Lance.Table;
    version: number;
    kinds: Map<string, boolean>;
    samples: Map<string, Promise<Float32Array[]>>;
  };

  private async forVersion(table: Lance.Table) {
    const version = await table.version();
    if (this.held?.table !== table || this.held.version !== version)
      this.held = { table, version, kinds: new Map(), samples: new Map() };
    return this.held;
  }

  async pictureSample(space: string, tree?: string) {
    const t = await this.table(this.layout.rowsName, "read");
    const column = this.layout.spaces.find((s) => s.id === space)?.column;
    if (!t || !column) return [];
    const { samples } = await this.forVersion(t);
    const key = JSON.stringify([column, tree]);
    // The scan belongs to the table version. Only the wait belongs to this caller.
    checkDeadline();
    let reading = samples.get(key);
    if (!reading) {
      reading = this.readPictures(t, column, tree).catch((error) => {
        samples.delete(key);
        throw error;
      });
      samples.set(key, reading);
    }
    const sample = await reading;
    checkDeadline();
    return sample;
  }

  private async readPictures(t: Lance.Table, column: string, tree?: string) {
    const where =
      `viewKind IN ('image', 'video') AND array_element(${column}, 1) IS NOT NULL` +
      (tree === undefined ? "" : ` AND tree = ${sqlString(tree)}`);
    const sample = new PictureSample();
    for await (const batch of t.query().where(where).select(["key"])) {
      for (const key of batch.getChild("key")!) sample.add(key);
    }
    const keys = sample.keys();
    if (!keys.length) return [];
    const rows = await t
      .query()
      .where(`key IN (${sqlList(keys)})`)
      .select([column])
      .toArray();
    return rows.map((row) => Float32Array.from(row[column].toArray() as number[]));
  }

  async mayHold(kinds: readonly ViewKind[], space?: string): Promise<boolean> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return false;
    const column = this.layout.spaces.find((s) => s.id === space)?.column;
    if (space !== undefined && !column) return false;
    const { kinds: held } = await this.forVersion(t);
    for (const kind of kinds) {
      const key = `${column ?? ""}:${kind}`;
      if (!held.has(key)) {
        checkDeadline();
        const where =
          `viewKind = ${sqlString(kind)}` +
          (column ? ` AND array_element(${column}, 1) IS NOT NULL` : "");
        const [row] = await t.query().where(where).select(["viewKind"]).limit(1).toArray();
        held.set(key, !!row);
      }
      if (held.get(key)) return true;
    }
    return false;
  }
}
