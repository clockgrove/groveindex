/** Patches and removes documents, waiting saves among them. */
import type { DocumentSelector, PatchResult } from "../contract/documents.ts";
import type { RemoveResult, RemoveSelector } from "../contract/removal.ts";
import { meets, patchIndexed } from "../edits.ts";
import { publishCheckpoint, SOURCE_BATCH } from "../indexer.ts";
import { checkAllAlone } from "../remove-selector.ts";
import type { Chosen } from "../step.ts";
import { matchesFieldType, PUSH_ORIGIN } from "../source.ts";
import { readForWrite, writeBatch, type FieldValue } from "../store.ts";
import { type IndexState, invalid } from "./state.ts";
import { readGet } from "./read.ts";
import { isAll, isFilter, selectDocuments } from "./select.ts";
import { upkeep } from "./upkeep.ts";
import { folderSaves } from "./jobs.ts";

export async function patch(
  index: IndexState,
  selector: DocumentSelector,
  fields: Record<string, FieldValue>,
): Promise<PatchResult> {
  if (index.o.readOnly) throw invalid("This index is read-only and never writes.");
  if (
    !fields ||
    typeof fields !== "object" ||
    Array.isArray(fields) ||
    !Object.keys(fields).length
  ) {
    throw invalid("Expected at least one field to patch.");
  }
  for (const [field, value] of Object.entries(fields)) {
    if (!matchesFieldType(value, index.o.fields[field]))
      throw invalid(`Invalid or undeclared field "${field}".`, { field });
  }
  const { changed, queued } = await mutateDocuments(index, selector, fields);
  return { patched: changed, queued };
}

export async function remove(index: IndexState, selector: RemoveSelector): Promise<RemoveResult> {
  if (index.o.readOnly) throw invalid("This index is read-only and never writes.");
  checkAllAlone(selector);
  const { changed, queued, job } = await mutateDocuments(index, selector);
  if (!isFilter(selector))
    await index.folderStore?.copy?.forget(
      index.collection,
      isAll(selector) ? undefined : [selector as string[]].flat(),
    );
  return { removed: changed, queued, at: new Date().toISOString(), ...(job && { job }) };
}

async function mutateDocuments(
  index: IndexState,
  selector: RemoveSelector,
  fields?: Record<string, FieldValue>,
): Promise<{ changed: number; queued: number; job?: string }> {
  if (index.folderStore) {
    // A document is chosen as the index holds it, as its waiting save will make it, or both.
    // The indexed one is changed in this call's step. A waiting save is made with the patch,
    // and not at all once a removal has chosen it.
    const saves = await folderSaves(index);
    const remove = !fields;
    const byFilter = isFilter(selector);
    // The step lock. While a commit writes a document for the first time, the index does not have
    // it yet, and the ledger may not say that it comes: a later save has replaced this one, and
    // was then given up. With the lock held no commit is halfway. Ids that the index holds, and
    // that no save waits for, are chosen without.
    let held: { release(): Promise<void> } | undefined;
    const release = async () => {
      const lock = held;
      held = undefined;
      await lock?.release();
    };
    // `steady` waits for that lock itself.
    const read = <T>(work: () => Promise<T>) => (held ? work() : saves.steady(work));
    const named =
      isFilter(selector) || isAll(selector) ? undefined : new Set([selector as string[]].flat());
    try {
      if (!named) held = await index.folderStore.hold();
      for (;;) {
        const { at, documents } = await saves.pending();
        const chosen: Chosen[] = [];
        let queued = 0;
        const indexed = new Set(
          (await read(() => selectDocuments(index, selector, remove))).map(({ path }) => path),
        );
        for (const id of indexed) {
          const pending = documents.get(id);
          if (!pending?.put && !pending?.patch)
            chosen.push({ id, ...(pending?.gone && { counted: true }) });
        }
        for (const [id, pending] of documents) {
          if (pending.gone || (named && !named.has(id))) continue;
          if (pending.put) {
            const { put, seq: over, origin } = pending;
            // A removal that is not of all leaves what another origin keeps.
            const waiting =
              !(remove && !isAll(selector) && origin !== PUSH_ORIGIN) &&
              (!byFilter || meets(put, selector.filter, index.o.fields));
            const inIndex = indexed.has(id);
            if (!waiting && !inIndex) continue;
            if (waiting) queued++;
            // Only the one that was chosen is changed: the indexed document, or the save.
            const part = waiting && inIndex ? undefined : inIndex ? "held" : "waiting";
            chosen.push(remove && !part ? { id } : { id, over, ...(part && { part }) });
            continue;
          }
          const stored = await read(() => readGet(index, { id }));
          if (!stored) continue;
          const now = { ...stored.fields, ...pending.patch } as Record<string, FieldValue>;
          if (byFilter && !meets(now, selector.filter, index.o.fields)) continue;
          if (
            remove &&
            !isAll(selector) &&
            !(await read(() => selectDocuments(index, [id], true))).length
          )
            continue;
          chosen.push({ id });
        }
        const sure =
          named &&
          [...named].every((id) => indexed.has(id)) &&
          chosen.every(({ over }) => over === undefined);
        if (!held && !sure) {
          held = await index.folderStore.hold();
          continue;
        }
        if (!chosen.length) {
          await index.engine.assertNotElsewhere();
          return { changed: 0, queued: 0 };
        }
        const made = await saves.change(chosen, at, fields, remove && isAll(selector), release);
        if (made) return { ...made, queued };
      }
    } finally {
      await release();
    }
  }
  const lock = await index.engine.acquireWriter();
  try {
    const selected = await readForWrite(index.store, () =>
      selectDocuments(index, selector, !fields),
    );
    const ids = [...new Set(selected.map(({ path }) => path))];
    if (ids.length === 0) await index.engine.assertNotElsewhere();
    let changed = 0;
    for (let i = 0; i < ids.length; i += SOURCE_BATCH) {
      await publishCheckpoint(i, Math.min(i + SOURCE_BATCH, ids.length), async (from, end) => {
        const part = new Set(ids.slice(from, end));
        let rows = selected.filter(({ path }) => part.has(path));
        await writeBatch(index.store, async (recovered) => {
          // Another writer may have changed both the match and its source since preflight.
          if (recovered) rows = await selectDocuments(index, selector, !fields, [...part]);
          if (rows.length && !fields) {
            const paths = rows.map((row) => row.path);
            await index.store.removePaths(index.collection, paths);
            await index.store.removeSources(index.collection, paths);
          } else if (rows.length && fields)
            await patchIndexed(index.store, index.collection, rows, () => fields, index.o.fields);
        });
        changed += rows.length;
      });
    }
    await upkeep(index, changed > 0, { removed: !fields && changed > 0 });
    return { changed, queued: 0 };
  } finally {
    await lock.release();
  }
}
