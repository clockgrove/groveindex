import { createHash } from "node:crypto";
import type { SnapshotRef } from "./contract/backup.ts";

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
  /** Only writers that exclude compaction between reading and deleting rows set this. */
  exactFragments?: true;
  /** Source fragment numbers by table, persisted before deletion. Absent on older records. */
  fragments?: Record<string, number[]>;
  /** A field patch can wait independently of removals of other documents. */
  patch?: true;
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
  /**
   * Set when this holds only earlier versions of documents that were saved again. Those start no
   * rewrite of their own: they go with the next one, or once they are `REPLACED_KEEP_MS` old.
   */
  replaced?: true;
}

/** How long the earlier version of a document that was saved again may stay in the store's files. */
export const REPLACED_KEEP_MS = 24 * 60 * 60_000;

/** Whether every copy of removed documents is gone. */
export interface RemovalStatus {
  complete: boolean;
  /**
   * When the oldest removal with a copy left was made. Every earlier one is complete. Absent while
   * that is not known, as when the index's copy in a bucket still has files to delete, or for some
   * minutes on a server that took the index over, while its disk can hold copies from before.
   */
  since?: string;
  /**
   * Collections with documents in the tables of earlier embedders and none in the current one.
   * Those tables can hold removed documents too, until each collection is rebuilt.
   */
  rebuild?: string[];
  /**
   * The snapshots that can still hold removed documents, on a server that takes them. Each goes at
   * its `until`. `complete` is about the index and its copy alone.
   */
  backups?: SnapshotRef[];
  /** Set when the place of the snapshots could not be read, so any of them may hold some. */
  backupsUnread?: true;
  /** Why a file that can hold removed documents was not deleted. It is tried again after a start. */
  error?: { code: string; message: string; hint?: string };
}

/** What the status says of a file that could not be deleted. Its name is in no answer. */
export function undeletable(error: unknown): NonNullable<RemovalStatus["error"]> {
  const kind = (error as NodeJS.ErrnoException | undefined)?.code;
  return {
    code: "unavailable",
    message: `A replaced file in the index folder could not be deleted${kind ? ` (${kind})` : ""}, and can hold removed documents.`,
    hint: "Let the server's account delete files in the index folder, then start the server again.",
  };
}

/** Names a vector without holding it. */
export function fingerprint(vector: ArrayLike<number>): string {
  const { buffer, byteOffset, byteLength } =
    vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return createHash("sha256")
    .update(new Uint8Array(buffer, byteOffset, byteLength))
    .digest("hex")
    .slice(0, 24);
}
