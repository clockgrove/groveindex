import type { LoadedDocument, Source, SourceDocument } from "../../src/source.ts";
import { sha256Hex } from "../../src/source.ts";

/** A picture the scripted embedder reads as its words, padded to `bytes`. */
export const picture = (words: string, bytes = words.length) =>
  new Uint8Array(Buffer.concat([Buffer.from(words), Buffer.alloc(bytes - words.length, 32)]));

/** A source whose documents are pictures that are read only when asked for. */
export function pictures(docs: Record<string, Uint8Array[]>): Source & { reads: number } {
  const source = {
    reads: 0,
    list: async (): Promise<SourceDocument[]> =>
      Object.keys(docs).map((id) => ({ id, uri: `urn:${id}`, path: id, version: "1" })),
    load: async (doc: SourceDocument): Promise<LoadedDocument> => ({
      bytes: new Uint8Array(),
      sha256: sha256Hex(doc.id),
      views: docs[doc.id]!.map((bytes, i) => ({
        view: `f${i}`,
        kind: "image" as const,
        sha256: sha256Hex(bytes),
        size: bytes.length,
        read: async () => {
          source.reads++;
          return bytes;
        },
      })),
    }),
  };
  return source;
}
