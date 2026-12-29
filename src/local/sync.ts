/** Makes the index hold what a sync request lists. */
import { syncViews, textImage } from "../text-image.ts";
import type { SyncRequest, SyncWritten } from "../contract/sync.ts";
import { startOver } from "../find.ts";
import { refreshTree } from "../indexer.ts";
import type { SourceDocument, UnreadDocument } from "../source.ts";
import { numbered, tended, readForWrite } from "../store.ts";
import { type IndexState, invalid } from "./state.ts";
import {
  documents,
  originOf,
  pushed,
  checkListing,
  checkTranscriberNamed,
  checkVectors,
  cacheSent,
  requireVectors,
} from "./sent.ts";
import { tidyAfterWrite, tidyReleased } from "./upkeep.ts";

export async function syncNow(
  index: IndexState,
  req: SyncRequest,
  secrets?: import("../remove-secrets.ts").SecretRemoval,
): Promise<SyncWritten> {
  if (index.o.readOnly) {
    throw invalid("This index is read-only and never writes.");
  }
  const docs = documents(req);
  const origin = originOf(req);
  checkVectors(index, req);
  const lock = await index.engine.acquireWriter();
  try {
    // Before the number, which reads the documents.
    if (req.rebuild) await index.store.dropDamaged?.();
    return await numbered(index.store, () => syncUnder(index, req, docs, origin, secrets));
  } finally {
    await lock.release();
    await tidyReleased(index);
  }
}

/** Called with the writer held, under one number: a newer save of a document stands. */
async function syncUnder(
  index: IndexState,
  req: SyncRequest,
  docs: SourceDocument[],
  origin: string,
  secrets?: import("../remove-secrets.ts").SecretRemoval,
): Promise<SyncWritten> {
  {
    const { contents, changes, needed } = await readForWrite(index.store, async () => {
      if (!req.rebuild) await index.engine.assertSameEmbedder();
      return checkListing(index, req, docs, origin);
    });
    checkTranscriberNamed(index, req, changes.stale);
    if (req.rebuild) await startOver(index.store, index.spaces, index.collection, origin);
    await cacheSent(index, req, docs);
    await requireVectors(index, changes.stale, contents, changes.previous);
    const unread: UnreadDocument[] = [];
    const skip = new Set(needed);
    const source = textImage()
      ? {
          ...req,
          documents: req.documents.map((doc) => {
            const readable = syncViews(doc, unread);
            if (!readable) skip.add(doc.id);
            return readable ?? doc;
          }),
        }
      : req;
    const stats = await refreshTree({
      secrets,
      store: index.store,
      embedders: index.spaces,
      ...(index.o.transcriber && {
        transcriber: index.o.transcriber,
        transcriberNamed: req.transcriber === index.o.transcriber.id,
        ...(index.language !== undefined && { language: index.language }),
      }),
      source: pushed(source, docs, true),
      fields: index.o.fields,
      tree: index.collection,
      onProgress: index.o.onProgress,
      changes,
      skip,
      unread,
      recordHead: true,
    });
    if (stats.written + stats.removed > 0) await tended(index.store);
    // The vectors a paid rebuild needs again are kept until every document is back.
    await tidyAfterWrite(index, {
      removed: stats.removed > 0,
      now: req.rebuild === true && !index.spaces.some((e) => e.paid === true),
      built: needed.length === 0,
    });
    return {
      needed,
      ...(unread.length > 0 && { unread }),
      ...secrets?.result,
      written: stats.written,
      removed: stats.removed,
      embeddedImages: stats.embeddedImages,
      embeddedTexts: stats.embeddedTexts,
      embeddedAudio: stats.embeddedAudio,
      embeddedVideo: stats.embeddedVideo,
      transcribedS: stats.transcribedS,
    };
  }
}
