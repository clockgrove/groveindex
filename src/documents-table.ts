/**
 * The documents table of an index in a folder: one row per searchable part of a document, one per
 * document, one for the embedders and one per collection's build record. A save changes all of them in
 * one commit.
 */
import type { Removal } from "./removal.ts";
import type { BuiltFrom, EmbedderRecord, SourceRow } from "./store.ts";

/** What a row is. Only a part has a vector or words, so only a part is found by a search. */
export type RowKind = "part" | "document" | "embedders" | "built";

/**
 * The columns the table has beside a part's. A declared field starts with a letter, so it never
 * takes one of these names. `_seq` is the number of the save that made the row.
 */
export const RECORD_COLUMNS = ["_row", "_origin", "_version", "_meta", "_record", "_seq"] as const;

/** Keeps the parts among the rows a filter matches. */
export const PARTS = "_row = 'part'";

const sqlString = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const sqlList = (xs: string[]): string => xs.map(sqlString).join(", ");

// A part's key never starts with `#`: its tree and path come first, with every `#` escaped.
export const documentKey = (tree: string, path: string): string =>
  `#document ${JSON.stringify([tree, path])}`;
export const builtKey = (tree: string): string => `#built ${JSON.stringify(tree)}`;

type Record_ = Record<string, unknown>;

export const documentRecord = (s: SourceRow): Record_ => ({
  key: documentKey(s.tree, s.path),
  _row: "document",
  tree: s.tree,
  path: s.path,
  sha256: s.sha256,
  _origin: s.origin,
  _version: s.version,
  _meta: s.meta,
});

/** The columns `toSource` reads. */
export const SOURCE_COLUMNS = ["tree", "path", "sha256", "_origin", "_version", "_meta"];

export const toSource = (o: Record_): SourceRow => ({
  tree: o.tree as string,
  path: o.path as string,
  origin: o._origin as string,
  version: o._version as string,
  sha256: o.sha256 as string,
  meta: o._meta as string,
});

export const builtRecord = (tree: string, built: BuiltFrom): Record_ => ({
  key: builtKey(tree),
  _row: "built",
  tree,
  _record: JSON.stringify({ head: built.head, at: built.at }),
});

export const toBuilt = (o: Record_): BuiltFrom => JSON.parse(o._record as string) as BuiltFrom;

export const EMBEDDERS_KEY = "#embedders";

/** One row for the set, in order. `at` says when it was recorded: a folder's newest set stands. */
export const embeddersRecord = (records: EmbedderRecord[], at: number): Record_ => ({
  key: EMBEDDERS_KEY,
  _row: "embedders",
  _record: JSON.stringify({ at, records }),
});

/** The recorded set and when it was recorded. */
export const toEmbedders = (o: Record_): { at: number; records: EmbedderRecord[] } =>
  JSON.parse(o._record as string);

/** A row of the vector cache. */
export type CacheRecord = { sha256: string; view: string; embedder: string; vec: Float32Array };

/** Rows that a save takes out. */
export type Gone =
  | { keys: string[] }
  /** Every part of these documents. */
  | { tree: string; paths: string[] }
  /** Everything of a collection: its parts, documents and build record. */
  | { tree: string };

export function goneWhere(gone: Gone): string {
  if ("keys" in gone) return `key IN (${sqlList(gone.keys)})`;
  const tree = `tree = ${sqlString(gone.tree)}`;
  return "paths" in gone ? `${PARTS} AND ${tree} AND path IN (${sqlList(gone.paths)})` : tree;
}

/** Whether a row is one of those taken out. */
function taker(gone: Gone): (o: Record_) => boolean {
  if ("keys" in gone) {
    const keys = new Set(gone.keys);
    return (o) => keys.has(o.key as string);
  }
  const paths = "paths" in gone ? new Set(gone.paths) : undefined;
  return (o) =>
    o.tree === gone.tree && (!paths || (o._row === "part" && paths.has(o.path as string)));
}

/** What one save changes in the table, gathered so that it is one commit. */
export class Changes {
  /** The rows to write, by key. */
  readonly rows = new Map<string, Record_>();
  private readonly gone: Gone[] = [];
  /** What the rows taken out leave behind, by id. Recorded before the commit. */
  readonly removals = new Map<string, Removal>();
  /** Rows of the vector cache, written at the same time as the commit. */
  readonly vectors: CacheRecord[] = [];
  /** Set once the save has ended: what comes later is another save's. */
  closed = false;
  /** The commit of this save that is being written, when one is. */
  committing?: Promise<void>;

  put(records: Record_[]): void {
    for (const record of records) this.rows.set(record.key as string, record);
  }

  /** Takes rows out: those the table holds, and those this save was going to write. */
  remove(gone: Gone): void {
    if (("keys" in gone && !gone.keys.length) || ("paths" in gone && !gone.paths.length)) return;
    const takes = taker(gone);
    for (const [key, record] of this.rows) if (takes(record)) this.rows.delete(key);
    this.gone.push(gone);
  }

  /** The documents this save takes out, by collection: `undefined` for a whole collection. */
  removed(): Map<string, Set<string> | undefined> {
    const found = new Map<string, Set<string> | undefined>();
    for (const gone of this.gone) {
      if (!("keys" in gone)) {
        if (!("paths" in gone)) found.set(gone.tree, undefined);
        continue;
      }
      for (const key of gone.keys) {
        if (!key.startsWith("#document ") || this.rows.has(key)) continue;
        const [tree, path] = JSON.parse(key.slice("#document ".length)) as [string, string];
        if (!found.has(tree)) found.set(tree, new Set());
        found.get(tree)?.add(path);
      }
    }
    return found;
  }

  /** The documents this save writes or takes parts of, by collection. */
  documents(): Map<string, Set<string>> {
    const found = new Map<string, Set<string>>();
    const add = (tree: unknown, path: unknown) => {
      if (typeof tree !== "string" || typeof path !== "string") return;
      found.set(tree, (found.get(tree) ?? new Set()).add(path));
    };
    for (const record of this.rows.values())
      if (record._row === "part" || record._row === "document") add(record.tree, record.path);
    for (const gone of this.gone)
      if ("paths" in gone) for (const path of gone.paths) add(gone.tree, path);
    return found;
  }

  /** Leaves these documents as the table holds them: a newer save wrote them. */
  withdraw(tree: string, paths: Set<string>): void {
    if (!paths.size) return;
    for (const [key, record] of this.rows)
      if (record.tree === tree && paths.has(record.path as string) && record._row !== "built")
        this.rows.delete(key);
    const keys = new Set([...paths].map((path) => documentKey(tree, path)));
    for (const [i, gone] of this.gone.entries()) {
      if ("keys" in gone) this.gone[i] = { keys: gone.keys.filter((key) => !keys.has(key)) };
      else if ("paths" in gone && gone.tree === tree)
        this.gone[i] = { tree, paths: gone.paths.filter((path) => !paths.has(path)) };
    }
    const left = this.gone.filter(
      (gone) => !("keys" in gone ? !gone.keys.length : "paths" in gone && !gone.paths.length),
    );
    this.gone.length = 0;
    this.gone.push(...left);
  }

  /** Whether a document goes and none takes its place. */
  get removesDocuments(): boolean {
    return this.gone.some((gone) =>
      "keys" in gone
        ? gone.keys.some((key) => key.startsWith("#document ") && !this.rows.has(key))
        : !("paths" in gone),
    );
  }

  get empty(): boolean {
    return this.rows.size === 0 && this.gone.length === 0;
  }

  /**
   * What is gathered now. `where` matches the rows to take out, and a row written in the same
   * commit stays. `bounded` says that it names its rows or their documents, so reading the rows it
   * matches is cheap. `written` takes out what was gathered, once it is in the table.
   */
  gathered(): { records: Record_[]; where?: string; bounded: boolean; written: () => void } {
    const records = [...this.rows.values()];
    const gone = [...this.gone];
    return {
      records,
      ...(gone.length && { where: gone.map((g) => `(${goneWhere(g)})`).join(" OR ") }),
      bounded: gone.every((g) => "keys" in g || "paths" in g),
      written: () => {
        for (const record of records)
          if (this.rows.get(record.key as string) === record)
            this.rows.delete(record.key as string);
        this.gone.splice(0, gone.length);
      },
    };
  }
}
