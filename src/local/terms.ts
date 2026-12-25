/** A request's filter and `where` as the terms a store compares. */
import type { FindQuery } from "../contract/find.ts";
import { pages } from "../find.ts";
import type { FilterTerm, Scalar } from "../store.ts";
import { checkTerms, resolveWhere, versionOrder } from "../where.ts";
import type { IndexState } from "./state.ts";

export async function filterTerms(
  index: IndexState,
  q: Pick<FindQuery, "filter" | "where">,
  /** The documents that are asked after, when the terms need not hold for others. */
  ids?: string[],
): Promise<FilterTerm[]> {
  const fields = index.o.fields;
  return [
    ...(q.where === undefined
      ? []
      : await resolveWhere(q.where, fields, index.store, index.collection, ids)),
    ...(ids ? [{ field: "id", op: "in" as const, value: ids }] : []),
    ...checkTerms(q.filter ?? [], fields),
    { field: "tree", op: "=" as const, value: index.collection },
  ];
}

/**
 * The terms as a store can compare them: a term on an ordered version names the values it allows
 * among the matching rows. The store still checks each row's own value as it reads it.
 */
export async function storeTerms(
  index: IndexState,
  q: Pick<FindQuery, "filter" | "where">,
): Promise<FilterTerm[]> {
  const filter = await filterTerms(index, q);
  const fields = index.o.fields;
  const allowed = new Map<FilterTerm, Set<Scalar>>();
  for (const term of filter) if (versionOrder(term, fields)) allowed.set(term, new Set());
  if (allowed.size === 0) return filter;
  for await (const page of pages({ store: index.store, filter }, fields))
    for (const { row } of page)
      for (const [{ field }, values] of allowed) values.add(row.fields[field] as Scalar);
  return filter.map((term) => {
    const values = allowed.get(term);
    return values ? { ...term, op: "in" as const, value: [...values] } : term;
  });
}
