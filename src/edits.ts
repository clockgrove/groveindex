/** What a write by field values does, to the indexed documents and to those still queued. */
import { pages } from "./find.ts";
import type { Fields, FieldValue, FilterTerm, Row, SourceRow, Store } from "./store.ts";
import { markOf } from "./transcriber.ts";
import { meetsOrder, meetsTerm, versionOrder } from "./where.ts";

/** Puts strings in the order the tables compare them in, by code point. */
function below(a: string | number, b: string | number): boolean {
  if (typeof a === "number" || typeof b === "number") return a < b;
  for (let i = 0; ; i++) {
    const [x, y] = [a.charCodeAt(i), b.charCodeAt(i)];
    if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) && !Number.isNaN(y);
    if (x === y) continue;
    // Halves of a pair stand for code points past every single unit.
    const past = (unit: number) => unit >= 0xd800 && unit < 0xe000;
    return past(x) === past(y) ? x < y : past(y);
  }
}

/** Whether a document that has these values is one that a write to the matching documents is for. */
export const meets = (
  values: Record<string, FieldValue>,
  terms: FilterTerm[],
  fields: Fields,
): boolean =>
  terms.every((term) =>
    versionOrder(term, fields)
      ? meetsOrder(values, [term])
      : meetsTerm(values[term.field], { ...term, access: true }, below),
  );

/** Sets fields on documents as they are indexed, without reading or embedding them again. */
export async function patchIndexed(
  store: Store,
  tree: string,
  sources: SourceRow[],
  patch: Record<string, FieldValue>,
  fields: Fields,
): Promise<void> {
  const paths = sources.map((row) => row.path);
  const filter: FilterTerm[] = [
    { field: "tree", op: "=", value: tree },
    { field: "id", op: "in", value: paths },
  ];
  // The old digest includes the original fields. A subsequent put or sync must recheck them.
  await store.putSources(sources.map((source) => ({ ...source, meta: markOf(source.meta) })));
  if (store.setFields) return store.setFields(filter, patch);
  for await (const page of pages({ store, filter }, fields, { vectors: true }))
    await store.upsert(
      page.map(({ row }) => ({ ...(row as Row), fields: { ...row.fields, ...patch } })),
    );
}
