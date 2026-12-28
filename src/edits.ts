/** What a write by field values does, to the indexed documents and to those still queued. */
import { pages } from "./find.ts";
import type { Fields, FieldValue, FilterTerm, Row, SourceRow, Store } from "./store.ts";
import { markOf } from "./transcriber.ts";
import { meetsOrder, meetsTerm, versionOrder } from "./where.ts";

/** Whether a document that has these values is one that a write to the matching documents is for. */
export const meets = (
  values: Record<string, FieldValue>,
  terms: FilterTerm[],
  fields: Fields,
): boolean =>
  terms.every((term) =>
    versionOrder(term, fields)
      ? meetsOrder(values, [term])
      : meetsTerm(values[term.field], { ...term, access: true }),
  );

/** Sets fields on documents as they are indexed, without reading or embedding them again. */
export async function patchIndexed(
  store: Store,
  tree: string,
  sources: SourceRow[],
  patch: (path: string) => Record<string, FieldValue>,
  fields: Fields,
): Promise<void> {
  const paths = sources.map((row) => row.path);
  const filter: FilterTerm[] = [
    { field: "tree", op: "=", value: tree },
    { field: "id", op: "in", value: paths },
  ];
  // The old digest includes the original fields. A subsequent put or sync must recheck them.
  await store.putSources(sources.map((source) => ({ ...source, meta: markOf(source.meta) })));
  const rows: Row[] = [];
  for await (const page of pages({ store, filter }, fields, { vectors: true }))
    for (const { row } of page)
      rows.push({ ...(row as Row), fields: { ...row.fields, ...patch(row.path) } });
  // As a document that is saved again. All at once: a page can end inside a document.
  await store.replacePaths(tree, [...new Set(rows.map((row) => row.path))], rows, true);
}
