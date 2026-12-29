import type { GroveIndexErrorCode } from "../errors.ts";
import type { UnreadDocument } from "../source.ts";
import type { PutDocument, PutOptions } from "./documents.ts";
import type { Price } from "./sync.ts";

/** A write an ingest job does: the job to wait for. */
export interface Queued {
  job: string;
}

/**
 * A document a job fetches when it runs: from a public `https` URL, or by content hash from the
 * index's blob source. Everything but the body is as in `PutDocument`.
 */
export type SourceReference = Omit<
  PutDocument,
  "markdown" | "bytes" | "file" | "document" | "assetBytes" | "screenshot" | "mediaType"
> & { mediaType: string } & ({ url: string } | { sha256: string });

export interface IngestRequest extends PutOptions {
  documents: PutDocument | SourceReference | (PutDocument | SourceReference)[];
  /** Starts a new run of the same documents: the same runId and documents give the same job while its result stands; it is not an idempotency key. */
  runId?: string;
}

/** An ingest job: its documents counted by the state each one is in. */
export interface IngestJobStatus {
  secretsRemoved?: number;
  job: string;
  collection: string;
  /** `failed` when the job ended with at least one failed document; the others are committed. */
  outcome: "running" | "paused" | "cancelled" | "committed" | "failed";
  total: number;
  /** Processed, and waiting for the writer to publish them. */
  embedded: number;
  /** Searchable by words while their vectors are still due. */
  wordsOnly?: number;
  /** Published: where a save waits for the index's copy in a bucket, those the copy has. `removed` of them were removals. */
  committed: number;
  removed: number;
  failed: number;
  /** Replaced by a later write of the same document before they were committed. */
  superseded: number;
  cancelled: number;
  /** What the hosted spaces' work costs, once counted; always before any of it is spent. */
  price?: Price;
  embeddedImages: number;
  embeddedTexts: number;
  embeddedAudio: number;
  embeddedVideo: number;
  transcribedS: number;
  /** Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed. */
  unread?: UnreadDocument[];
  errors: {
    id: string;
    error: { code: GroveIndexErrorCode | (string & {}); message: string; hint?: string };
  }[];
  /** Why no document can be processed right now. The job goes on when this passes. */
  blocked?: { code: GroveIndexErrorCode | (string & {}); message: string; hint?: string };
}

export type IngestJobAction = "pause" | "resume" | "cancel";
