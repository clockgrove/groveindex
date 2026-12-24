import type { DocumentSelector } from "./documents.ts";

/** The documents to remove. `all` takes the whole collection, whoever added its documents. */
export type RemoveSelector = DocumentSelector | { all: true };

export interface RemoveResult {
  /** The indexed documents it removed. */
  removed: number;
  /** The documents of jobs, not indexed yet, that it took back. */
  queued: number;
  /** When they were removed. Every copy is gone once `status().removal` is complete, or names a later time. */
  at: string;
}
