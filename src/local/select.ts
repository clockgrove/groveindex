/** Which documents a patch or a removal chooses. */
import type { RemoveSelector } from "../contract/removal.ts";
import { GroveIndexError } from "../errors.ts";
import { namesOf } from "../find.ts";
import { sourceBatches } from "../indexer.ts";
import { PUSH_ORIGIN } from "../source.ts";
import { filterTerm } from "../wire.ts";
import type { SourceRow, FilterTerm } from "../store.ts";
import { type IndexState, invalid } from "./state.ts";
import { filterTerms } from "./terms.ts";

export async function selectDocuments(
  index: IndexState,
  selector: RemoveSelector,
  remove: boolean,
  candidates?: string[],
): Promise<SourceRow[]> {
  const byId = typeof selector === "string" || Array.isArray(selector);
  const wanted = new Set<string>();
  if (byId) {
    for (const id of candidates ?? [selector].flat()) {
      if (typeof id !== "string") throw invalid("Expected a document id.");
      wanted.add(id);
    }
  } else if (remove && isAll(selector)) {
    // Everything goes, whoever added it.
    const rows = await index.store.sources(index.collection);
    const among = candidates && new Set(candidates);
    return among ? rows.filter((row) => among.has(row.path)) : rows;
  } else {
    const parsed = filterTerm
      .array()
      .min(1)
      .safeParse(isFilter(selector) ? selector.filter : undefined);
    if (!parsed.success || "ids" in selector) throw invalid("Expected ids or a nonempty filter.");
    for (const { field } of parsed.data) {
      if (!Object.hasOwn(index.o.fields, field))
        throw invalid(`Unknown filter field "${field}".`, { field });
    }
    // Missing fields never match a mutation, even for !=.
    const filter = await filterTerms(index, {
      filter: parsed.data.map((term) => ({ ...term, access: true })),
    });
    if (candidates) filter.push({ field: "id", op: "in", value: candidates });
    for await (const page of namesOf({ store: index.store, filter }, index.o.fields)) {
      for (const { id } of page) wanted.add(id);
    }
  }
  const selected: SourceRow[] = [];
  for await (const { batch, held } of sourceBatches(
    index.store,
    index.collection,
    [...wanted],
    (id) => id,
  )) {
    for (const id of batch) {
      const row = held.get(id);
      if (!row) continue;
      if (remove && row.origin !== PUSH_ORIGIN) {
        if (!byId) continue;
        throw new GroveIndexError(
          "conflict",
          `Document "${id}" is held by origin "${row.origin}".`,
          { details: { id, origin: row.origin } },
        );
      }
      selected.push(row);
    }
  }
  return selected;
}

export const isAll = (s: RemoveSelector): s is { all: true } =>
  typeof s === "object" && "all" in s && s.all === true;

export const isFilter = (s: RemoveSelector): s is { filter: FilterTerm[] } =>
  typeof s !== "string" && !Array.isArray(s) && "filter" in s;
