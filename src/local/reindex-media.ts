/** Re-read a held view only when the new space has no cached vector for it. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BlobSource } from "../blob-source.ts";
import type { PutDocument } from "../contract/documents.ts";
import type { SyncDocument } from "../contract/sync.ts";
import { checkDeadline } from "../deadline.ts";
import { queueFormat, readsQueueFormat } from "../index-format.ts";
import type { LanceStore } from "../lance-store.ts";
import { queuedDocument } from "../parts.ts";
import { fromBase64 } from "../portable.ts";
import { type LoadedDocument, sha256Hex, type Source, viewBytes, viewSha256 } from "../source.ts";
import type { QueueFile } from "../step.ts";
import { sentContent } from "./sent.ts";

async function matching(doc: LoadedDocument, hash: string) {
  for (const view of doc.views) {
    if (viewSha256(view) !== hash) continue;
    const bytes = await viewBytes(view);
    if (bytes && sha256Hex(bytes) === hash) return bytes;
  }
  return undefined;
}

async function queued(store: LanceStore, tree: string, hash: string) {
  const ledger = await store.ledger();
  if (!ledger) return undefined;
  const waiting = ledger.waiting(tree).filter((row) => row.file);
  for (const [file, rows] of Map.groupBy(waiting, (row) => row.file!)) {
    checkDeadline();
    const bytes = await readFile(join(store.dir, file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes || !readsQueueFormat(queueFormat(bytes))) continue;
    const { documents } = JSON.parse(bytes.toString()) as QueueFile;
    for (const row of rows) {
      const doc = documents[row.id];
      if (!doc) continue;
      if ("content" in doc && doc.content?.views.some((v) => v.sha256 === hash)) {
        const found = await matching(
          sentContent(await queuedDocument(store.dir, doc as SyncDocument), true),
          hash,
        );
        if (found) return found;
      }
      const { bytes: body, screenshot, assetBytes } = doc as PutDocument;
      for (const encoded of [body, screenshot, ...Object.values(assetBytes ?? {})]) {
        if (!encoded) continue;
        const raw = fromBase64(encoded);
        if (sha256Hex(raw) === hash) return raw;
      }
    }
  }
  return undefined;
}

export async function reindexMedia(
  store: LanceStore,
  tree: string,
  path: string,
  hash: string,
  blobs?: BlobSource,
  source?: Source,
) {
  const read = await blobs?.read(hash);
  if (read?.found) return read.bytes;
  const held = await queued(store, tree, hash);
  if (held || !source) return held;
  const doc = (await source.list()).find((d) => d.id === path);
  if (!doc) return undefined;
  return matching(await source.load(doc), hash);
}
