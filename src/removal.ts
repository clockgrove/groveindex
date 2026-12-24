import { createHash } from "node:crypto";

/**
 * What removing documents still has to do. It is written with the removal and dropped once no copy
 * is left, so an interrupted removal is finished later and never looks complete.
 */
export interface Removal {
  id: string;
  /** When the documents were removed. */
  at: number;
  /** When the last file that held them was written again without them; 0 before that. */
  rewrittenAt: number;
  /** Fingerprints of their vectors, to find the cached ones. */
  vectors: string[];
  /** The hashes of their pictures and recordings. */
  media: string[];
  /** Whether to drop every cached vector and vendor job that no document uses. */
  unused: boolean;
  /** The collections `unused` is about; every one when absent. */
  unusedIn?: string[];
  /** The collection being rebuilt from the cached vectors. They are kept until it is built. */
  rebuilding?: string;
  /** The ids of the removed documents by collection, which the ledger's settled rows still name. */
  ids?: Record<string, string[]>;
}

/** Whether every copy of removed documents is gone. */
export interface RemovalStatus {
  complete: boolean;
  /** When the oldest removal with a copy left was made. Every earlier one is complete. */
  since?: string;
}

export const removalStatus = (held: Removal[]): RemovalStatus =>
  held.length === 0
    ? { complete: true }
    : { complete: false, since: new Date(Math.min(...held.map((r) => r.at))).toISOString() };

/** Names a vector without holding it. */
export function fingerprint(vector: ArrayLike<number>): string {
  const { buffer, byteOffset, byteLength } =
    vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return createHash("sha256")
    .update(new Uint8Array(buffer, byteOffset, byteLength))
    .digest("hex")
    .slice(0, 24);
}
