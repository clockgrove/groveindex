import type { SyncDocument } from "../../src/contract/sync.ts";
import { sha256Hex } from "../../src/source.ts";

/** A document of this many pages of text. Ten pages are one span, which is embedded in one call. */
export function book(pages: number, id = "book"): SyncDocument {
  const views = Array.from({ length: pages }, (_, i) => {
    const text = `page ${i + 1} of the ${id} about a lantern`;
    const anchor = { page: i + 1 };
    return { view: `p${i + 1}`, kind: "text" as const, anchor, sha256: sha256Hex(text), text };
  });
  const content = { sha256: sha256Hex(id), views };
  return { id, uri: `doc://${id}`, version: "1", fields: {}, content };
}
