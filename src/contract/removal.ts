import type { DocumentSelector } from "./documents.ts";

/** The documents to remove. `all` takes the whole collection, whoever added its documents. */
export type RemoveSelector =
  (DocumentSelector & { all?: never; ids?: never }) | { all: true; filter?: never; ids?: never };

export interface RemoveResult {
  /** The indexed documents it removed. */
  removed: number;
  /** The documents of jobs, not indexed yet, that it took back. */
  queued: number;
  /** When they were removed. Every copy is gone once `status().removal` is complete, or names a later time. */
  at: string;
  /**
   * Set when the index keeps a copy in a bucket that does not have the removal yet: searches no
   * longer find the documents, and a restore of the copy still would. The job with this id is done
   * once the copy has the removal.
   */
  job?: string;
}
