/** What jobs and saves need of the index. */
import { bodyKind } from "../media-type.ts";
import type { SyncRequest } from "../contract/sync.ts";
import { hostedOf } from "../embedder.ts";
import { startOver } from "../find.ts";
import type { JobHost } from "../ingest-jobs.ts";
import type { LanceStore } from "../lance-store.ts";
import { DEFAULT_BODY_LIMIT } from "../push.ts";
import { readForWrite } from "../store.ts";
import { gated, transcriberNotNamed } from "../transcriber.ts";
import type { IndexState } from "./state.ts";
import {
  documents,
  originOf,
  sentContent,
  checkListing,
  checkTranscriberNamed,
  checkVectors,
  cacheSent,
  requireVectors,
} from "./sent.ts";
import { pendingOf, priced } from "./pending.ts";

/** The parts of this index its jobs and saves work with. */
export function jobHost(index: IndexState, store: LanceStore): JobHost {
  const single = (request: SyncRequest) => {
    const docs = documents(request);
    return { docs, contents: new Map(request.documents.map((d) => [d.id, d.content])) };
  };
  return {
    store,
    collection: index.collection,
    spaces: index.spaces,
    fields: index.o.fields,
    removeSecrets: index.o.removeSecrets,
    ...(index.o.transcriber && { transcriber: index.o.transcriber }),
    ...(index.language !== undefined && { language: index.language }),
    bodyLimit: index.o.bodyLimit ?? DEFAULT_BODY_LIMIT,
    hosted: index.spaces.some((space) => hostedOf(space) !== undefined),
    writing: async (work) => {
      const lock = await index.engine.acquireWriter();
      try {
        return await readForWrite(store, work);
      } finally {
        await lock.release();
      }
    },
    assertSameEmbedder: () => index.engine.assertSameEmbedder(),
    startOver: (origin) => startOver(store, index.spaces, index.collection, origin),
    originOf: (request) => originOf(request),
    checkSync: (request) => {
      documents(request);
      checkVectors(index, request);
    },
    listing: (request, view) =>
      checkListing(index, request, documents(request), originOf(request), view),
    checkSent: async (request, stale, into) => {
      checkTranscriberNamed(index, request, stale);
      await requireVectors(index, stale, single(request).contents, new Map(), into);
    },
    loadSent: (request) => {
      const doc = single(request).docs[0]!;
      return { doc, loaded: sentContent(request.documents[0]!, true) };
    },
    cacheSent: (request, into) => cacheSent(index, request, single(request).docs, into),
    checkPut: (mediaType, { transcriber }) => {
      const t = index.o.transcriber;
      if (t && gated(t) && transcriber !== t.id && bodyKind(mediaType) === "audio")
        throw transcriberNotNamed(t, "put");
    },
    price: async (doc, loaded) =>
      priced(
        index,
        await pendingOf(
          index,
          { list: async () => [doc], load: async () => loaded },
          { stale: [doc], previous: new Map() },
        ),
      ).price,
  };
}
