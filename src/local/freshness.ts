/** Whether the index still matches what it was built from. */
import { heardBy } from "../indexer.ts";
import { PUSH_ORIGIN } from "../source.ts";
import { gated, heardOtherwise } from "../transcriber.ts";
import type { IndexState } from "./state.ts";

function gatedTranscriber(index: IndexState): boolean {
  return index.o.transcriber !== undefined && gated(index.o.transcriber);
}

function anyPaid(index: IndexState): boolean {
  return index.spaces.some((e) => e.paid === true);
}

/** Whether a source wrote any document; with `heardBy`, a recording something else heard. */
export async function fromElsewhere(index: IndexState, heardBy?: string): Promise<boolean> {
  if (index.store.hasOthers) return index.store.hasOthers(index.collection, PUSH_ORIGIN, heardBy);
  return (await index.store.sources(index.collection)).some(
    (s) => s.origin !== PUSH_ORIGIN && (heardBy === undefined || heardOtherwise(s.meta, heardBy)),
  );
}

export async function isFresh(index: IndexState): Promise<boolean> {
  if (index.o.source === undefined) {
    if ((await index.store.builtFrom(index.collection)) === undefined) return false;
    const { unchanged } = index.o;
    const by = heardBy(index.listening());
    if (unchanged === undefined && by === undefined) return true;
    // Pushed documents cannot be read again here, so they do not make the source stale.
    if (by !== undefined && (await fromElsewhere(index, by))) return false;
    if (unchanged === undefined) return true;
    const rows = await index.store.sources(index.collection);
    return unchanged(
      rows.map(({ path, origin, version, sha256 }) => ({ id: path, origin, version, sha256 })),
    );
  }
  if ((anyPaid(index) || gatedTranscriber(index)) && !index.o.readOnly) return false;
  return (await index.engine.refresh()).fresh;
}
