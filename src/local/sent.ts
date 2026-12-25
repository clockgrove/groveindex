/** What a sync request holds: checked, compared with the index, and read as a source. */
import type { SyncContent, SyncDocument, SyncRequest } from "../contract/sync.ts";
import { sourceDocument, fromBase64 } from "../portable.ts";
import { cacheKey, inputsOf } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { mediaSeconds } from "../hosted/media.ts";
import { sourceChanges, modalityOf, heardBy, TEXT_VIEW, VECTOR_TAG } from "../indexer.ts";
import {
  DEFAULT_ORIGIN,
  documentInput,
  type LoadedDocument,
  type LoadedView,
  PUSH_ORIGIN,
  sha256Hex,
  type Source,
  type SourceDocument,
} from "../source.ts";
import { checkId } from "../push.ts";
import type { Store } from "../store.ts";
import { gated, transcriberNotNamed } from "../transcriber.ts";
import { type IndexState, invalid } from "./state.ts";

export function documents(req: SyncRequest): SourceDocument[] {
  const seen = new Set<string>();
  for (const d of req.documents) {
    checkId(d.id);
    if (seen.has(d.id)) throw invalid(`Document id "${d.id}" is listed twice.`, { id: d.id });
    seen.add(d.id);
    // A search reads its hits by their keys, which hold the names of their views.
    const odd = d.content?.views.find(({ view }) => view.includes("\0"));
    if (odd)
      throw invalid(`A view's name in "${d.id}" holds a NUL character, which no filter can name.`, {
        id: d.id,
        view: odd.view,
      });
  }
  return req.documents.map(sourceDocument);
}

export function originOf(req: SyncRequest): string {
  if (req.origin === PUSH_ORIGIN) {
    throw invalid(`The origin "${PUSH_ORIGIN}" is reserved for put.`, { origin: req.origin });
  }
  return req.origin ?? DEFAULT_ORIGIN;
}

export function pushed(req: SyncRequest, docs: SourceDocument[], withImages: boolean): Source {
  const content = new Map(req.documents.map((d) => [d.id, d.content]));
  return {
    origin: originOf(req),
    list: async () => docs,
    head: async () => req.head ?? "",
    load: async (doc) => sentContent({ id: doc.id, content: content.get(doc.id) }, withImages),
  };
}

export function sentContent(
  { id, content: c }: Pick<SyncDocument, "id"> & { content?: SyncContent | undefined },
  withImages: boolean,
): LoadedDocument {
  if (c === undefined) throw invalid(`No content was sent for "${id}".`, { id });
  return {
    bytes: new Uint8Array(),
    sha256: c.sha256,
    views: c.views.map((v): LoadedView => {
      const kind = modalityOf(v.kind);
      const view: LoadedView = { view: v.view, sha256: v.sha256 };
      if (v.kind !== undefined) view.kind = v.kind;
      if (v.anchor !== undefined) view.anchor = v.anchor;
      if (v.context !== undefined) view.context = v.context;
      if (v.pixels !== undefined) view.pixels = v.pixels;
      if (v.seconds !== undefined) view.seconds = v.seconds;
      else if ((kind === "audio" || kind === "video") && v[kind] !== undefined) {
        const seconds = mediaSeconds(fromBase64(v[kind]));
        if (seconds !== undefined) view.seconds = seconds;
      }
      // What is cached under a hash is what has that hash.
      const sent =
        kind === "text"
          ? (v.plain ?? v.text ?? "")
          : withImages && v[kind] !== undefined
            ? fromBase64(v[kind])
            : undefined;
      if (sent !== undefined && sha256Hex(sent) !== v.sha256)
        throw invalid(`View "${v.view}" of "${id}" does not match its sha256.`, {
          id,
          view: v.view,
        });
      if (kind === "text") {
        view.text = v.text ?? "";
        if (v.plain !== undefined) view.plain = v.plain;
      } else if (v.read && v[kind] === undefined) {
        view.read = v.read;
        if (v.size !== undefined) view.size = v.size;
      } else {
        const bytes = withImages && v[kind] !== undefined ? fromBase64(v[kind]) : new Uint8Array();
        view[kind] = bytes;
      }
      return view;
    }),
  };
}

export async function checkListing(
  index: IndexState,
  req: SyncRequest,
  docs: SourceDocument[],
  origin: string,
  store: Store = index.store,
) {
  const contents = new Map(req.documents.map((d) => [d.id, d.content]));
  const changes = await sourceChanges(
    store,
    index.collection,
    docs,
    origin,
    index.o.fields,
    req.rebuild,
    (d) => contents.get(d.id) !== undefined,
    heardBy(index.listening()),
  );
  const needed = changes.stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
  return { contents, changes, needed };
}

/**
 * Refuses, before anything is written, a sync that would run a gated transcriber it did not
 * name: one whose stale documents send audio. (`syncSource` asks `pending()` before its first,
 * content-less request.)
 */
export function checkTranscriberNamed(
  index: IndexState,
  req: SyncRequest,
  docs: SourceDocument[],
): void {
  const t = index.o.transcriber;
  if (t === undefined || !gated(t) || req.transcriber === t.id) return;
  const contents = new Map(req.documents.map((d) => [d.id, d.content]));
  // A document with its own transcript views is never transcribed, so is not audible.
  const audible = docs.some((d) => {
    const views = contents.get(d.id)?.views ?? [];
    return (
      !views.some((v) => v.kind === "transcript") &&
      views.some((v) => v.kind === "audio" && (v.read || (v.audio ?? "").length > 0))
    );
  });
  if (audible) throw transcriberNotNamed(t);
}

export function checkVectors(index: IndexState, req: SyncRequest): void {
  const byId = new Map(index.spaces.map((e) => [e.id, e]));
  const asked = (vs: Record<string, number[]> | undefined): [string, number[]][] =>
    Object.entries(vs ?? {});
  const sent = req.documents.some(
    (d) =>
      asked(d.content?.textVectors).length > 0 ||
      d.content?.views.some((v) => asked(v.vectors).length > 0),
  );
  if (!sent) return;
  const bad = (vec: number[], dimension: number) =>
    !Array.isArray(vec) || vec.length !== dimension || !vec.every(Number.isFinite);
  const check = (
    space: string,
    vec: number[],
    what: string,
    where: Record<string, unknown>,
  ): void => {
    const e = byId.get(space);
    const by = req.vectorsBy?.find((x) => x.id === space);
    if (e === undefined || by === undefined || by.revision !== e.revision) {
      throw new GroveIndexError(
        "embedder_changed",
        `The request's vectors name the space "${space}", which this index does not have as such.`,
        {
          details: {
            expected: index.spaces.map(({ id, revision }) => ({ id, revision })),
            got: req.vectorsBy ?? null,
          },
        },
      );
    }
    if (bad(vec, e.dimension)) {
      throw invalid(
        `${what} has a ${space} vector that is not ${e.dimension} finite numbers.`,
        where,
      );
    }
  };
  for (const d of req.documents) {
    for (const [space, vec] of asked(d.content?.textVectors)) {
      check(space, vec, `Document "${d.id}"`, { id: d.id, view: TEXT_VIEW });
    }
    for (const v of d.content?.views ?? []) {
      for (const [space, vec] of asked(v.vectors)) {
        check(space, vec, `Document "${d.id}" view "${v.view}"`, { id: d.id, view: v.view });
      }
    }
  }
}

export async function cacheSent(
  index: IndexState,
  req: SyncRequest,
  docs: SourceDocument[],
  store: Store = index.store,
): Promise<void> {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const rows = new Map<string, { sha256: string; view: string; vec: Float32Array }[]>();
  const add = (space: string, sha256: string, view: string, vec: number[]) => {
    const e = index.spaces.find((x) => x.id === space);
    if (e === undefined) return;
    const key = cacheKey(index.collection, e);
    rows.set(key, [...(rows.get(key) ?? []), { sha256, view, vec: Float32Array.from(vec) }]);
  };
  for (const d of req.documents) {
    const doc = byId.get(d.id);
    if (d.content === undefined || doc === undefined) continue;
    for (const v of d.content.views) {
      for (const [space, vec] of Object.entries(v.vectors ?? {})) {
        add(space, v.sha256, VECTOR_TAG[modalityOf(v.kind)], vec);
      }
    }
    for (const [space, vec] of Object.entries(d.content.textVectors ?? {})) {
      add(space, sha256Hex(documentInput(doc, index.o.fields, d.content.views)), TEXT_VIEW, vec);
    }
  }
  for (const [key, vectors] of rows) await store.cacheVectors(key, vectors);
}

export async function requireVectors(
  index: IndexState,
  stale: SourceDocument[],
  contents: Map<string, SyncContent | undefined>,
  known: Map<string, { sha256: string; meta: string }>,
  store: Store = index.store,
): Promise<void> {
  for (const d of stale) {
    const c = contents.get(d.id);
    if (c === undefined) continue;
    const was = known.get(d.path);
    if (was?.sha256 === c.sha256) continue;
    for (const v of c.views) {
      const modality = modalityOf(v.kind);
      if (modality === "text" || v[modality] !== undefined || v.read) continue;
      for (const space of index.spaces.filter((e) => inputsOf(e).includes(modality))) {
        const [hit] = await store.cachedVectors(cacheKey(index.collection, space), [
          { sha256: v.sha256, view: VECTOR_TAG[modality] },
        ]);
        if (!hit) {
          throw invalid(
            `Document "${d.id}" view "${v.view}" has no ${modality} and no cached ${space.id} vector.`,
            { id: d.id, view: v.view },
          );
        }
      }
    }
  }
}
