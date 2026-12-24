/**
 * The documents table of an index in a folder: one row per searchable part of a document, one per
 * document, one per embedder and one per collection's build record. A save changes all of them in
 * one commit.
 */
import type { Removal } from "./removal.ts";
import type { BuiltFrom, EmbedderRecord, SourceRow } from "./store.ts";

/** What a row is. Only a part has a vector or words, so only a part is found by a search. */
export type RowKind = "part" | "document" | "embedder" | "built";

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

/** One row per space, in order. `at` says when the set was recorded: a folder's newest set stands. */
export const embedderRecords = (records: EmbedderRecord[], at: number): Record_[] =>
  records.map((record, position) => ({
    key: `#embedder ${position}`,
    _row: "embedder",
    _record: JSON.stringify({ position, at, record }),
  }));

/** The recorded set and when it was recorded, from its rows. */
export function toEmbedders(rows: Record_[]): { at: number; records: EmbedderRecord[] } {
  const held = rows
    .map(
      (o) =>
        JSON.parse(o._record as string) as { position: number; at: number; record: EmbedderRecord },
    )
    .sort((a, b) => a.position - b.position);
  return { at: held[0]?.at ?? 0, records: held.map((h) => h.record) };
}

/** Rows that a save takes out. */
export type Gone =
  | { keys: string[] }
  /** Every part of these documents. */
  | { tree: string; paths: string[] }
  /** Everything of a collection: its parts, documents and build record. */
  | { tree: string }
  | { kind: RowKind };

export function goneWhere(gone: Gone): string {
  if ("keys" in gone) return `key IN (${sqlList(gone.keys)})`;
  if ("kind" in gone) return `_row = ${sqlString(gone.kind)}`;
  const tree = `tree = ${sqlString(gone.tree)}`;
  return "paths" in gone ? `${PARTS} AND ${tree} AND path IN (${sqlList(gone.paths)})` : tree;
}

/** Whether a row is one of those taken out. */
function taker(gone: Gone): (o: Record_) => boolean {
  if ("keys" in gone) {
    const keys = new Set(gone.keys);
    return (o) => keys.has(o.key as string);
  }
  if ("kind" in gone) return (o) => o._row === gone.kind;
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
  /** Set once the save has ended: what comes later is another save's. */
  closed = false;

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

  get empty(): boolean {
    return this.rows.size === 0 && this.gone.length === 0;
  }

  /** Matches the rows to take out. A row written in the same commit stays. */
  get where(): string | undefined {
    if (!this.gone.length) return undefined;
    return this.gone.map((gone) => `(${goneWhere(gone)})`).join(" OR ");
  }

  clear(): void {
    this.rows.clear();
    this.gone.length = 0;
  }
}
