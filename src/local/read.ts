/** Documents by id, by filter and by the media they hold. */
import { checkDeadline, type ReadOptions } from "../deadline.ts";
import { textRows, textSlice } from "../search-page.ts";
import type { GetRequest, ListRequest, ListResult, StoredDocument } from "../contract/documents.ts";
import { leading, named } from "../find.ts";
import type { FilterTerm } from "../store.ts";
import { type IndexState, invalid } from "./state.ts";
import { filterTerms, storeTerms } from "./terms.ts";

export async function readGet(
  index: IndexState,
  request: GetRequest,
): Promise<StoredDocument | null> {
  {
    const { id, where, text } = request;
    const filter: FilterTerm[] = [...(request.filter ?? []), { field: "id", op: "=", value: id }];
    const [found] = (await readList(index, { where, filter, limit: 1 })).documents;
    if (!found || text === undefined) return found ?? null;
    const terms = await filterTerms(index, { where, filter });
    checkDeadline();
    const rows = await textRows(index.store, { tree: index.collection, id }, index.o.fields, terms);
    checkDeadline();
    return rows.length > 0
      ? {
          ...found,
          text: textSlice(rows, text === true ? {} : text, index.passageModel !== undefined),
        }
      : found;
  }
}

export async function readList(index: IndexState, request: ListRequest): Promise<ListResult> {
  const { offset = 0, limit = 20 } = request;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000
  ) {
    throw invalid("Expected a non-negative offset and a limit from 1 to 1000.");
  }
  const filter = await filterTerms(index, request);
  checkDeadline();
  const asked = { store: index.store, filter };
  const found = await leading(asked, index.o.fields);
  checkDeadline();
  if (found.size === 0) await index.engine.assertNotElsewhere();
  const unique = [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const end = offset + limit;
  const documents = (await named(asked, unique.slice(offset, end), index.o.fields)).map((row) => ({
    id: row.id,
    uri: row.uri,
    fields: { ...row.fields, ...row.sidecar },
    ...(row.metadata !== undefined && { metadata: row.metadata }),
  }));
  return { documents, ...(end < unique.length && { nextOffset: end }) };
}

export async function readHasMedia(
  index: IndexState,
  request: ReadOptions & { sha256: string; filter?: FilterTerm[] },
): Promise<boolean> {
  {
    const filter = await storeTerms(index, request);
    checkDeadline();
    const rows = await index.store.query({
      filter: [...filter, { field: "sha256", op: "=", value: request.sha256 }],
      kinds: ["image", "audio", "video"],
      limit: 1,
    });
    return rows.length > 0;
  }
}

export async function localPaths(
  index: IndexState,
  ids: string[],
): Promise<Record<string, string>> {
  if (index.o.source === undefined) return {};
  const wanted = new Set(ids);
  const out: Record<string, string> = {};
  for (const d of await index.o.source.list()) if (wanted.has(d.id)) out[d.id] = d.path;
  return out;
}
