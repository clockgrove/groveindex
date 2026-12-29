/** Helpers for rows, and for the SQL that finds them. */
import type * as Lance from "@lancedb/lancedb";
import { plainWords } from "../portable.ts";
import { type Row, VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { TableLayout } from "./layout.ts";

export const sqlString = (s: string): string => `'${s.replaceAll("'", "''")}'`;
export const sqlList = (xs: string[]): string => xs.map(sqlString).join(", ");
export const FORGET_BATCH = 256;
/** Writes rows by their key, and with `replaces` deletes the others it matches in the same commit. */
export const merge = (t: Lance.Table, on: string | string[], replaces?: string) => {
  const builder = t.mergeInsert(on).whenMatchedUpdateAll().whenNotMatchedInsertAll();
  return replaces === undefined
    ? builder
    : builder.whenNotMatchedBySourceDelete({ where: replaces });
};

/** The record of a part, as the documents table holds it. */
export function partRecord(
  r: Row,
  { fields, spaces }: Pick<TableLayout, "fields" | "spaces">,
): Record<string, unknown> {
  const o: Record<string, unknown> = {
    key: r.key,
    _row: "part",
    tree: r.tree,
    id: r.id,
    uri: r.uri,
    path: r.path,
    sha256: r.sha256,
    view: r.view,
    viewKind: r.viewKind,
    viewAnchor: r.anchor ? JSON.stringify(r.anchor) : null,
    text: r.text ?? null,
    _searchText: plainWords(r.searchText ?? r.text ?? "") || null,
    provenance: r.provenance ? JSON.stringify(r.provenance) : null,
    // Plain metadata is always an object. A tuple keeps sidecars distinct without a table migration.
    metadata: r.passageLabel
      ? JSON.stringify([r.metadata ?? null, r.sidecar ?? null, r.passageLabel])
      : r.sidecar
        ? JSON.stringify([r.metadata ?? null, r.sidecar])
        : r.metadata
          ? JSON.stringify(r.metadata)
          : null,
  };
  for (const n of Object.keys(fields)) o[n] = r.fields[n] ?? null;
  for (const s of spaces) o[s.column] = r.vectors[s.id] ?? null;
  return o;
}

/** About the bytes a record adds to the table: its words twice, and four for each number of a vector. */
const sizeOf = (record: Record<string, unknown>) =>
  Object.values(record).reduce<number>(
    (sum, value) =>
      sum +
      (typeof value === "string"
        ? 2 * value.length
        : value instanceof Float32Array || Array.isArray(value)
          ? 4 * value.length
          : 8),
    0,
  );
export const sizeOfAll = (records: Record<string, unknown>[]) =>
  records.reduce((sum, record) => sum + sizeOf(record), 0);

export const pathsWhere = (tree: string, paths: string[]) =>
  `tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`;

/** Documents by collection, as many at a time as a filter names. */
export function* pagesOf(all: Map<string, string[]>): Iterable<{ tree: string; paths: string[] }> {
  for (const [tree, paths] of all)
    for (let i = 0; i < paths.length; i += FORGET_BATCH)
      yield { tree, paths: paths.slice(i, i + FORGET_BATCH) };
}

export const present = (v: unknown) => v !== null && v !== undefined;

/** What the key and the view of a part of a clip end with, when an embedder's job cut it. */
export const SEGMENT = /#s\d+\.\d+$/;

export const vectorColumns = async (t: Lance.Table) =>
  (await t.schema()).fields
    .map(({ name }) => name)
    .filter((name) => name.startsWith(VECTOR_COLUMN_PREFIX));

/** The collection's part of a cached vector's key. */
export const cacheOwner = (embedder: string) => /^\/[^/]*\//.exec(embedder)?.[0] ?? "";
