import { SecretRemoval } from "../remove-secrets.ts";
/** Writes pushed documents. */
import { refusedMedia } from "../text-image.ts";
import { outside } from "../deadline.ts";
import type { PutDocument, PutOptions, PutWritten } from "../contract/documents.ts";
import { transcriptionAudio, sourceChanges, heardBy, refreshTree } from "../indexer.ts";
import { canonicalizePut, DEFAULT_BODY_LIMIT, readPut } from "../push.ts";
import {
  type LoadedDocument,
  PUSH_ORIGIN,
  type SourceDocument,
  type UnreadDocument,
} from "../source.ts";
import { readForWrite } from "../store.ts";
import { gated, transcriberNotNamed } from "../transcriber.ts";
import { type IndexState, invalid } from "./state.ts";
import { staged } from "../telemetry.ts";
import { upkeep } from "./upkeep.ts";
import { folderSaves } from "./jobs.ts";

/** The documents as they are saved. */
async function converted(
  index: IndexState,
  given: PutDocument[],
  options: PutOptions,
  within: PutOptions["within"],
  secrets?: SecretRemoval,
) {
  const limit = index.o.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const canonical = new Map<string, { loaded: LoadedDocument; secrets?: SecretRemoval }>();
  const docs: SourceDocument[] = [];
  const unread: UnreadDocument[] = [];
  const sent: Awaited<ReturnType<typeof readPut>>[] = [];
  for (const d of given) {
    const read = await staged("convert", () => outside(() => readPut(d, limit, within)));
    try {
      const conversion = secrets && new SecretRemoval();
      const { source, loaded, warnings } = await staged("convert", () =>
        outside(() =>
          canonicalizePut(
            read.doc,
            index.o.fields,
            options,
            limit,
            read.sourcePath,
            index.passageModel,
            false,
            conversion,
          ),
        ),
      );
      sent.push(read);
      docs.push(source);
      canonical.set(source.id, { loaded, secrets: conversion });
      for (const { code, message } of warnings) unread.push({ id: source.id, code, message });
    } catch (error) {
      if (given.length === 1 || !refusedMedia(error)) throw error;
      unread.push({ id: d.id, code: error.code, message: error.message });
    }
  }
  return { canonical, docs, unread, sent };
}

export async function put(
  index: IndexState,
  documents: PutDocument | PutDocument[],
  { within, ...options }: PutOptions = {},
): Promise<PutWritten> {
  if (index.o.readOnly) throw invalid("This index is read-only and never writes.");
  const secrets = index.o.removeSecrets ? new SecretRemoval() : undefined;
  const given = [documents].flat().map((d) => {
    if (!secrets) return d;
    const input = new SecretRemoval();
    const clean = input.put(d);
    secrets.defer(d.id, input.removed);
    return clean;
  });
  const seen = new Set<string>();
  for (const d of given) {
    if (seen.has(d?.id)) throw invalid(`Document id "${d.id}" is given twice.`, { id: d.id });
    seen.add(d?.id);
    if (d.collection !== undefined && d.collection !== index.collection) {
      throw invalid(
        `Document "${d.id}" names collection "${d.collection}", not "${index.collection}".`,
        {
          id: d.id,
          collection: d.collection,
        },
      );
    }
  }
  const { canonical, docs, unread, sent } = await converted(index, given, options, within, secrets);
  if (docs.length === 0 && unread.length)
    return {
      ...secrets?.result,
      writtenIds: [],
      unchangedIds: [],
      embeddedImages: 0,
      embeddedAudio: 0,
      embeddedTexts: 0,
      transcribedS: 0,
      unread,
    };
  const folder = index.folderStore && (await folderSaves(index));
  const lock = folder ? { release: async () => {} } : await index.engine.acquireWriter();
  try {
    const read = () =>
      readForWrite(index.store, async () => {
        await index.engine.assertSameEmbedder();
        return sourceChanges(
          index.store,
          index.collection,
          docs,
          PUSH_ORIGIN,
          index.o.fields,
          false,
          undefined,
          heardBy(index.listening()),
        );
      });
    const changes = await staged("read", () => (folder ? folder.steady(read) : read()));
    const stale = new Set(changes.stale.map((d) => d.id));
    const t = index.o.transcriber;
    const named = t !== undefined && options.transcriber === t.id;
    // Refused before anything is written, as sync refuses it.
    if (t !== undefined && gated(t) && !named) {
      const audible = docs.some(
        (d) =>
          stale.has(d.id) &&
          transcriptionAudio(canonical.get(d.id)!.loaded.views, "run").length > 0,
      );
      if (audible) throw transcriberNotNamed(t, "put");
    }
    if (folder) {
      // Written to the ledger first. A step, this program's or another's, commits them.
      const refused = unread.filter(({ id }) => !canonical.has(id));
      const prepared = docs.map((doc) => ({
        doc,
        // A conversion discarded for lack of room takes its count with it.
        ...canonical.get(doc.id)!,
        warnings: unread.filter(({ id }) => id === doc.id),
      }));
      // The folder keeps what it has room for while they wait, and nothing is kept here.
      canonical.clear();
      docs.length = 0;
      const saved = await folder.put(sent, prepared, options);
      saved.unread.push(...refused);
      if (secrets) {
        for (const id of saved.written) secrets.written(id);
        secrets.removed += saved.counts.secretsRemoved ?? 0;
      }
      return {
        ...secrets?.result,
        writtenIds: saved.written,
        unchangedIds: saved.unchanged,
        embeddedImages: saved.counts.embeddedImages ?? 0,
        embeddedTexts: saved.counts.embeddedTexts ?? 0,
        embeddedAudio: saved.counts.embeddedAudio ?? 0,
        transcribedS: saved.counts.transcribedS ?? 0,
        ...(saved.unread.length > 0 && { unread: saved.unread }),
      };
    }
    const stats = await refreshTree({
      secrets,
      store: index.store,
      embedders: index.spaces,
      ...(t && {
        transcriber: t,
        transcriberNamed: named,
        ...(index.language !== undefined && { language: index.language }),
      }),
      source: {
        origin: PUSH_ORIGIN,
        list: async () => docs,
        load: async (doc) => {
          const prepared = canonical.get(doc.id)!;
          secrets?.defer(doc.id, prepared.secrets?.removed ?? 0);
          return prepared.loaded;
        },
      },
      fields: index.o.fields,
      tree: index.collection,
      changes,
      partial: true,
      partly: (document) => unread.push(document),
    });
    await upkeep(index, stats.written > 0);
    return {
      ...secrets?.result,
      writtenIds: docs.filter((d) => stale.has(d.id)).map((d) => d.id),
      unchangedIds: docs.filter((d) => !stale.has(d.id)).map((d) => d.id),
      embeddedImages: stats.embeddedImages,
      embeddedTexts: stats.embeddedTexts,
      embeddedAudio: stats.embeddedAudio,
      transcribedS: stats.transcribedS,
      ...(unread.length > 0 && { unread }),
    };
  } finally {
    await lock.release();
  }
}
