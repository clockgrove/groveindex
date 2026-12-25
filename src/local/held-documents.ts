/** Which documents the index has, and which of the others wait to be indexed. */
import { setImmediate } from "node:timers/promises";
import type { HeldDocumentsRequest, HeldDocumentsResult } from "../contract/documents.ts";
import { checkDeadline } from "../deadline.ts";
import { meets } from "../edits.ts";
import { GroveIndexError } from "../errors.ts";
import { namesOf } from "../find.ts";
import { sourceBatches } from "../indexer.ts";
import { LanceStore } from "../lance-store.ts";
import type { Waiting } from "../ledger.ts";
import type { FilterTerm } from "../store.ts";
import { checkTerms, parseWhere } from "../where.ts";
import { type IndexState, invalid } from "./state.ts";
import { filterTerms } from "./terms.ts";

/** The ids that one read asks for. */
const BATCH = 256;

/** `shown` runs a read of the index as a search does: see `LanceStore.published`. */
export async function readHeldDocuments(
  index: IndexState,
  request: HeldDocumentsRequest,
  shown: <T>(read: () => Promise<T>) => Promise<T>,
): Promise<HeldDocumentsResult> {
  if (!request || !Array.isArray(request.ids) || !request.ids.every((id) => typeof id === "string"))
    throw invalid("heldDocuments needs ids: an array of document ids.");
  checkTerms(request.filter ?? [], index.o.fields);
  const ids = [...new Set(request.ids)];
  // Before the index, so that a document saved between the two reads is found there.
  const waiting = await waitingFor(index, ids);
  const held = await shown(async () => {
    const found = await indexed(index, request, ids);
    if (ids.length && !found.size) await index.engine.assertNotElsewhere();
    return found;
  });
  const others = ids.filter((id) => !held.has(id));
  // A save that searches do not show until the folder's copy has it waits too.
  const store = index.folderStore;
  const unshown =
    store?.showsCopy && others.length
      ? await store.steady(() => indexed(index, request, others))
      : new Set<string>();
  const terms = queuedTerms(index, request);
  const queued = others.filter((id) => {
    const pending = waiting.get(id);
    if (pending?.gone) return false;
    if (!pending?.put) return unshown.has(id);
    return terms !== undefined && meets({ ...pending.put, id, path: id }, terms, index.o.fields);
  });
  return { ids: ids.filter((id) => held.has(id)), queued };
}

/** What the waiting writes make of these documents. A folder without a ledger has none. */
async function waitingFor(index: IndexState, ids: string[]) {
  const ledger = index.store instanceof LanceStore ? await index.store.ledger() : undefined;
  const rows: Waiting[] = [];
  for (let i = 0; ledger && i < ids.length; i += BATCH) {
    // The ledger answers at once: others get their turn between two batches.
    await setImmediate();
    checkDeadline();
    rows.push(...ledger.waitingOf(index.collection, ids.slice(i, i + BATCH)));
  }
  const { pendingOf } = await import("../step.ts");
  return pendingOf(rows);
}

/** The terms that a waiting document is held to by the fields it was sent with, or nothing when those cannot tell. */
function queuedTerms(
  index: IndexState,
  { where, filter = [] }: HeldDocumentsRequest,
): FilterTerm[] | undefined {
  try {
    return [...(where === undefined ? [] : parseWhere(where, index.o.fields)), ...filter];
  } catch (error) {
    // A field that only indexed documents have.
    if (error instanceof GroveIndexError) return undefined;
    throw error;
  }
}

/** Those of these documents that the index has and the filter matches. */
async function indexed(
  index: IndexState,
  { where, filter }: HeldDocumentsRequest,
  ids: string[],
): Promise<Set<string>> {
  const { store, collection } = index;
  const found = new Set<string>();
  if (where === undefined && !filter?.length) {
    for await (const { batch, held } of sourceBatches(store, collection, ids, (id) => id))
      for (const id of batch) if (held.has(id)) found.add(id);
    return found;
  }
  for (let i = 0; i < ids.length; i += BATCH) {
    checkDeadline();
    const terms = await filterTerms(index, { where, filter }, ids.slice(i, i + BATCH));
    for await (const page of namesOf({ store, filter: terms }, index.o.fields))
      for (const { id } of page) found.add(id);
  }
  return found;
}
