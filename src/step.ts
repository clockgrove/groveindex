import { SecretRemoval } from "./remove-secrets.ts";
/**
 * The saves of an index kept in a folder. Every save, removal and job is written to the folder's
 * ledger first. Submitted documents can be published in two passes. Each takes work under
 * the folder's step lock, prepares without it and takes it again only for a commit.
 * So a save, a patch or a removal never waits while another document is prepared. The commit
 * looks again at what changed meanwhile. Any program on the folder can run a step, and a step can
 * run twice with the same result.
 *
 * One program at a time prepares jobs in a collection, under its prepare lock. A save
 * that a caller waits for is prepared by the caller's program, which claims it in the ledger.
 */
import { isSpeechModel, unknownLanguage } from "./speech.ts";
import { missingMedia, refusedMedia, syncViews } from "./text-image.ts";
import { askTogether, type AskedText } from "./ask-together.ts";
import { endedBy, endSignal, finishChanges, outside } from "./deadline.ts";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BlobSource } from "./blob-source.ts";
import { CANARY_VIEW, storeCanaries } from "./canary.ts";
import type { PutDocument, PutOptions } from "./contract/documents.ts";
import type { IngestJobStatus, IngestRequest, SourceReference } from "./contract/jobs.ts";
import type { Price, SyncDocument, SyncRequest, SyncResult } from "./contract/sync.ts";
import { syncFolders } from "./durable.ts";
import { patchIndexed } from "./edits.ts";
import { cacheKey, type Embedder, embedderKey, hostedOf, indexedInputs } from "./embedder.ts";
import { forCaller, GroveIndexError, isDamage, withoutBucketText } from "./errors.ts";
import { textRequests } from "./hosted/embedder.ts";
import {
  cacheMedia,
  embedPieces,
  type Piece,
  vectorsOf,
  segmentsOf,
  checkOwner,
  embedderRecord,
  missingPaths,
  type RefreshOptions,
  refreshTree,
  recordBuild,
  type RefreshStats,
  textPieces,
  vecKey,
  wantedBy,
  widenedRecords,
} from "./indexer.ts";
import { notWriter, PUBLISHED } from "./index-format.ts";
import type { JobHost } from "./ingest-jobs.ts";
import { resolveIngestSource } from "./ingest-source.ts";
import { Parts, partWent, queuedDocument } from "./parts.ts";
import { ingestSpans } from "./ingest-spans.ts";
import type { CopyWait } from "./folder-copy.ts";
import { queueFormat, readsQueueFormat } from "./index-format.ts";
import { QUEUE_FOLDER, retired } from "./lance-store.ts";
import type { Failure, JobCounts, Ledger, Queued, Waiting, Work } from "./ledger.ts";
import { type Held, hold, holderEnded, holderLock, isServed, tryLock } from "./ledger-lock.ts";
import { modalityOf, settled } from "./portable.ts";
import { slots } from "./several.ts";
import { canonicalizePut, checkId, readPut, resolvedBlob } from "./push.ts";
import { locked, Remake } from "./reindex.ts";
import type { Removal } from "./removal.ts";
import {
  checkDocument,
  documentMeta,
  type LoadedDocument,
  PUSH_ORIGIN,
  type ReadProblem,
  sha256Hex,
  type SourceDocument,
  type UnreadDocument,
  viewKind,
} from "./source.ts";
import { type StagedWrites, stagedStore } from "./staged-store.ts";
import type { CachedVector, EmbedderRecord, FieldValue, Row, SourceRow, Store } from "./store.ts";
import { failureOf, operate, Operation, operation, spent, staged } from "./telemetry.ts";
import { heardOtherwise, hearing, markOf } from "./transcriber.ts";

/** The documents one step takes. A save waits for at most one step of another's work. */
const STEP_DOCUMENTS = 64;
/**
 * A job's finished vectors go to the vector cache in groups: before those that wait and the next
 * document or span take longer than this to make together, which is about the most a killed program
 * leaves to be made again. A step makes two such groups at most, and commits.
 */
const CACHE_WORK_MS = 2000;
/** The most characters that were sent of a document whose texts go to a hosted model with others'. */
const SHORT = 64 * 1024;
/** How often a document of a job is tried before it has failed. */
const TRIES = 3;
const RETRY_MS = 60_000;
/** How often a save looks whether a step it cannot run itself has done its work. */
const ASK_MS = 15;
/** How long a partial words batch allows for the next submission to reach the ledger. */
const SUBMIT_IDLE_MS = 100;
/** How often a program asks for the prepare lock while another prepares the jobs. */
const PREPARE_ASK_MS = 1000;
/** How long a save waits for the embedders that a reindex changes to. */
const NEXT_MS = 20_000;
/** By folder and collection, the job runners of this program waiting for their turn. */
const queues = new Map<string, FolderSaves[]>();
/** The most bytes of one document sent to a job. */
const DOCUMENT_LIMIT = 64 * 1024 * 1024;
/** How long a `sync` that the copy did not confirm is known when it is sent again. */
const UNCONFIRMED_MS = 60_000;
/** How long an ended job is kept. */
const KEPT_MS = 30 * 24 * 60 * 60_000;
const COUNTED = [
  "embeddedImages",
  "embeddedTexts",
  "embeddedAudio",
  "embeddedVideo",
  "transcribedS",
] as const;
type Counts = Partial<Record<(typeof COUNTED)[number] | "removed" | "secretsRemoved", number>>;

/** What a waiting document's work needs beside the documents of its request. */
type Facts = { secretsRemoved?: number } & (
  | ({ kind: "put"; origin: string; resolvedBlob?: true; short?: true } & Patched)
  | ({ kind: "fetch"; origin: string } & Patched)
  | ({ kind: "sync"; origin: string; version: string; meta: string } & Patched)
  | ({ origin: string; whoever?: true } & Pick<Chosen, "over" | "part">)
);

// A waiting put can be converted again from JSON, which drops symbol keys.
function putFacts(doc: PutDocument): Facts {
  return { kind: "put", origin: PUSH_ORIGIN, ...(resolvedBlob in doc && { resolvedBlob: true }) };
}

/**
 * The fields that patches set on a save while it waited, and the number of the last of them: the
 * save is made with them, and is that patch's write.
 */
type Patched = { patched?: Record<string, FieldValue>; patchedBy?: number };

/**
 * A document a patch or a removal is for. `over` is the waiting save of the document when it was
 * chosen, and `part` says which of the two was chosen when not both: the document as the index
 * `held` it, or as the `waiting` save makes it.
 */
export interface Chosen {
  id: string;
  over?: number;
  part?: "held" | "waiting";
  /** The index held the document when it was chosen, and a removal of it waited: it counts. */
  counted?: true;
}

/**
 * A request's queue file: its documents as they were sent, and what was asked with them. This form
 * is the first, which names no format. Another one begins with its number: see `queueFormat`.
 */
export type QueueFile = {
  removeSecrets?: boolean;
  options?: PutOptions & Pick<SyncRequest, "vectorsBy">;
  /** Where each document sent as a file was read from. */
  sourcePaths?: Record<string, string>;
  documents: Record<string, PutDocument | SyncDocument | SourceReference>;
};

/** The queue files that were read last, as many as take `most` bytes, and at least one. */
class ReadFiles {
  private readonly most: number;
  private bytes = 0;
  private readonly files = new Map<string, { file: QueueFile; bytes: number }>();

  constructor(most: number) {
    this.most = most;
  }

  get(name: string): QueueFile | undefined {
    const found = this.files.get(name);
    if (!found) return;
    this.files.delete(name);
    this.files.set(name, found);
    return found.file;
  }

  /** Makes room for a file of this many bytes, before it is parsed. */
  room(bytes: number) {
    for (const [name, one] of this.files) {
      if (this.bytes + bytes <= this.most) break;
      this.files.delete(name);
      this.bytes -= one.bytes;
    }
  }

  add(name: string, file: QueueFile, bytes: number) {
    this.files.set(name, { file, bytes });
    this.bytes += bytes;
  }
}

// Only fixed diagnostics can be reconstructed safely. A transcriber can put document text in a message.
const speechMessages = {
  speech_may_be_missing: "Some speech may be missing.",
  whisper_vnni:
    "This processor lacks the VNNI instructions, without which Whisper can leave out speech, above all speech that repeats.",
};
type JobWarning = UnreadDocument & { reason?: keyof typeof speechMessages };

/** What a job records of itself in the ledger: names, numbers and codes. */
interface Details {
  /** Set by a sync that lists the whole origin: what the collection is then built from. */
  finish?: { origin: string; head: string; requires?: number[] };
  price?: Price;
  counts?: Counts;
  unread?: Pick<JobWarning, "id" | "code" | "reason">[];
}

type Prepared = {
  secrets?: SecretRemoval;
  doc: SourceDocument;
  loaded: LoadedDocument;
  seed?: SyncRequest;
  warnings?: ReadProblem[];
};

/** A waiting save as it was sent, before anything is spent on it. */
interface Opened {
  prepared: Prepared;
  /** The document with the fields that patches set while it waited. */
  doc: SourceDocument;
  options: QueueFile["options"];
  unread: JobWarning[];
  /** Whether the index holds it as sent. */
  same: boolean;
}

/** A document of a job whose texts the step sent to the hosted models with those of others. */
interface Ahead {
  opened?: Opened;
  /** The vectors of its texts by cache key and content. They are in the vector cache. */
  vectors: StagedWrites["vectors"];
  /** How many of them were made for it, and not found. */
  embedded: number;
  /** About the bytes that it and its vectors take. */
  bytes: number;
  /** Why one of its texts has no vector, and since when. */
  failed?: { error: unknown; at: number };
}

/** Vectors of the waiting save `seq` that are not in the vector cache yet. */
interface Uncached {
  seq: number;
  /** The ledger's count of resets when they were made. */
  resets: number;
  vectors: StagedWrites["vectors"];
}

/** What a step made of one waiting document, before the commit. */
type Made = {
  deferred?: Piece[];
  vectorBytes?: number;
  media?: { file: string; parts: string[] };
  /** Rows to write in place of the document's. Absent when what the index holds is as sent. */
  output?: { source: SourceRow; rows: Row[]; vectors: StagedWrites["vectors"] };
  counts: Counts;
  unread: JobWarning[];
  /** Removals found converting an unchanged file, credited only if recovering its disk write. */
  recoveredSecrets?: number;
  /** The number of the last patch the document was made with. */
  patchedBy?: number;
  /** Whether the embedders that a reindex changes to have its media too, or none do. */
  whole?: boolean;
};

/** What a step reads of the index once for all its documents. */
interface Known {
  incomplete?: Set<string>;
  held: Map<string, SourceRow>;
  embedders: EmbedderRecord[];
}

/** What a commit needs of the index, read under the hold of the step lock that commits. */
interface Read {
  held: Awaited<ReturnType<JobHost["store"]["heldDocuments"]>>;
  embedders: EmbedderRecord[];
}

/** What a step took: its rows, and what the index held then. */
interface Taken {
  rows: Waiting[];
  known: Known;
  /** The stored number of each document that has one: what "unchanged" is judged against. */
  judged: Map<string, number>;
  /** The ledger's count of resets. */
  resets: number;
}

interface WordsBatch {
  taken: Taken;
  made: Map<number, Made | "unchanged">;
  separate: Set<number>;
  bytes: number;
}

/** How a save that waited for its documents ended. */
export interface Saved {
  written: string[];
  unchanged: string[];
  counts: Counts;
  unread: UnreadDocument[];
}

/** What the waiting writes of one document make of it. */
export type Pending =
  | { gone: true; put?: undefined; patch?: undefined }
  | {
      put: Record<string, FieldValue>;
      /** The number of the waiting save. */
      seq: number;
      origin: string;
      gone?: undefined;
      patch?: undefined;
    }
  | { patch: Record<string, FieldValue>; gone?: undefined; put?: undefined };

export interface StepOptions {
  /** Where a document given by content hash is read from. */
  blobs?: BlobSource;
  /** Told what each step used, once it ends, for each job it worked on. */
  onStep?: (job: string, op: Operation) => void;
}

const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new GroveIndexError("invalid_input", message, { details });

const shown = (thrown: GroveIndexError) => {
  const { code, message, hint } = forCaller(thrown).error;
  return { code, message, ...(hint !== undefined && { hint }) };
};

const typed = (error: unknown) =>
  error instanceof GroveIndexError
    ? error
    : new GroveIndexError("unavailable", "The document could not be indexed.", { cause: error });

/** What the ledger keeps of a failure: its code and the plain values of its details, no text of a document. */
function failureFor(error: unknown): Failure {
  const { code, details } = typed(error);
  const safe = Object.entries(details).filter(
    ([name, value]) =>
      typeof value === "number" ||
      typeof value === "boolean" ||
      (name === "transcriber" && isSpeechModel(value)) ||
      (typeof value === "string" && ["origin", "mediaType", "reason", "status"].includes(name)),
  );
  return { code, ...(safe.length > 0 && { details: Object.fromEntries(safe) }) };
}

function fromLedger({ code, details }: Failure) {
  if (code === "model_missing" && details?.reason === "text_image") return missingMedia();
  if (
    code === "unsupported_media" &&
    details?.reason === "language_unsupported" &&
    isSpeechModel(details.transcriber)
  )
    return unknownLanguage(details.transcriber);
  return new GroveIndexError(code, `The document could not be indexed (${code}).`, {
    ...(details && { details }),
  });
}

/** The wait before the next try when a service was busy or down, which says nothing of the document. */
function busyFor(error: unknown): number | undefined {
  if (!(error instanceof GroveIndexError)) return;
  const { retryAfterMs, status } = error.details as Record<string, unknown>;
  const down = error.code === "remote_failed" && typeof status === "number" && status >= 500;
  if (error.code !== "rate_limited" && !down) return;
  return typeof retryAfterMs === "number" ? Math.max(1000, retryAfterMs) : RETRY_MS;
}

/** What a later release has written, which this one cannot read. */
const newer = (error: unknown) =>
  error instanceof GroveIndexError && error.code === "index_format_unsupported";

/** A program that lacks what a document needs leaves it waiting for one that has it. */
const lacking = (error: unknown) =>
  newer(error) ||
  (error instanceof GroveIndexError &&
    ["credential_missing", "model_missing", "dependency_missing"].includes(error.code));

/** About the bytes that what was made of a document takes: its words, and its vectors. */
const madeBytes = (made?: Made | "unchanged") =>
  (made === "unchanged" ? [] : (made?.output?.rows ?? [])).reduce(
    (sum, { text = "", searchText = "", vectors }) =>
      Object.values(vectors).reduce(
        (all, { byteLength }) => all + byteLength,
        sum + text.length + searchText.length,
      ),
    0,
  );

/** The bytes of a converted document. */
const preparedBytes = ({ loaded }: Prepared) =>
  loaded.views.reduce(
    (sum, { image, audio, video, text }) =>
      sum + [image, audio, video, text].reduce((all, part) => all + (part?.length ?? 0), 0),
    loaded.bytes.length,
  );

/** The characters of a value's strings, or more than `most` once they pass it. */
function lettersOf(value: unknown, most: number): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  let sum = 0;
  for (const part of Object.values(value)) {
    sum += lettersOf(part, most - sum);
    if (sum > most) break;
  }
  return sum;
}

/** Whether what was sent of a document is text alone, and brings no vectors. */
function isText(sent: PutDocument | SyncDocument | SourceReference): boolean {
  if ("version" in sent && "uri" in sent) {
    const { content } = sent as SyncDocument;
    return (
      !!content &&
      !content.textVectors &&
      content.views.every((view) => modalityOf(view.kind) === "text" && !view.vectors)
    );
  }
  const { markdown, document, assetBytes, screenshot } = sent as PutDocument;
  return (markdown !== undefined || document !== undefined) && !assetBytes && !screenshot;
}

/** Whether a hosted space made any of these vectors, its canary included. */
const paidIn = (space: Embedder, tree: string, vectors: StagedWrites["vectors"]) =>
  hostedOf(space) !== undefined &&
  [cacheKey(tree, space), embedderKey(space)].some((key) => vectors.get(key)?.size);

const submitted = (row: Waiting) => {
  const facts = factsOf(row);
  return row.kind === "put" && "kind" in facts && facts.kind !== "sync";
};

const factsOf = (row: Waiting) => (row.details ?? { origin: PUSH_ORIGIN }) as Facts;

const saveStamp = (row: Waiting) => Math.max(row.seq, (factsOf(row) as Patched).patchedBy ?? 0);

/** What the waiting writes make of their documents, in the order they were queued. */
export function pendingOf(rows: Waiting[]): Map<string, Pending> {
  const documents = new Map<string, Pending>();
  for (const row of rows) {
    const before = documents.get(row.id);
    if (row.kind === "remove") {
      // A removal of the indexed document alone leaves the save that waits.
      const beside = (factsOf(row) as Pick<Chosen, "part">).part === "held" && before?.put;
      if (!beside) documents.set(row.id, { gone: true });
    } else if (row.kind === "put") {
      const facts = factsOf(row) as Patched & { origin: string };
      documents.set(row.id, {
        put: { ...row.fields, ...facts.patched },
        seq: row.seq,
        origin: facts.origin,
      });
    } else if (before?.put) before.put = { ...before.put, ...row.fields };
    else if (!before?.gone) documents.set(row.id, { patch: { ...before?.patch, ...row.fields } });
  }
  return documents;
}

export class FolderSaves {
  private readonly host: JobHost;
  private readonly o: StepOptions;
  private readonly stopping = new AbortController();
  /** When a document that failed is tried again, by its number. */
  private readonly pauses = new Map<
    number,
    { at: number; job: string; blocked?: IngestJobStatus["blocked"] }
  >();
  /** Documents this program converted when it took them, by number. */
  private readonly prepared = new Map<number, Prepared>();
  /** What became of the documents of saves that wait here, by number. */
  private readonly results = new Map<number, Made | { error: unknown } | "unchanged">();
  /** The numbers of the documents a caller of this program waits for. They are tried once. */
  private readonly waited = new Set<number>();
  private readonly canaries: StagedWrites["vectors"] = new Map();
  /** The vectors of the jobs' documents that are made and not yet in the vector cache. */
  private uncached: Uncached[] = [];
  /** One answer of a hosted model at a time is written to the vector cache. */
  private readonly keeping = slots(1);
  /** How long the documents of `uncached` took to make together, by this clock. */
  private uncachedMs = 0;
  /**
   * Whether the step of the jobs has written a group of them, whether it has made its last one, and
   * the longest that one document or span took it.
   */
  private group = { written: false, last: false, longestMs: 0 };
  /** The long document that such a step ended in, for the next one: its first `spans` are in the vector cache. */
  private halfway?: {
    seq: number;
    resets: number;
    prepared: Prepared;
    counts: Counts;
    spans: number;
  };
  private now = () => performance.now();
  /** What this program made of its callers' saves whose commit has to wait, by number. */
  private readonly kept = new Map<number, Made>();
  /** This program's name in the ledger's claims, and the lock that says it lives. */
  private readonly holder = randomUUID();
  private alive?: Held;
  private readonly callers = slots(1);
  /**
   * The callers' waiting writes that a take of this program has read the index for, by number,
   * each with what that take found. Its caller makes it; the next commit of a caller writes it.
   */
  private readonly took = new Map<number, { row: Waiting; taken: Taken }>();
  /** One caller of this program at a time asks for the step lock: the others learn from it. */
  private readonly asking = slots(1);

  /** Runs a caller's work in its turn, and notes how long it waited for that. */
  private turn(turns: ReturnType<typeof slots>, work: () => Promise<void>): Promise<void> {
    const began = performance.now();
    return turns(() => {
      spent("turn", began);
      return work();
    });
  }

  private blocked?: IngestJobStatus["blocked"];
  private wakeup = Promise.withResolvers<void>();
  private running?: Promise<void>;
  private waiting = false;
  private settled?: PromiseWithResolvers<void>;

  /** A service retry can wait in the ledger. A step in progress or ready to run cannot. */
  async untilIdle() {
    while (this.running && (!this.waiting || this.woken))
      await (this.settled ??= Promise.withResolvers<void>()).promise;
  }

  private notifyIdle() {
    this.settled?.resolve();
    this.settled = undefined;
  }

  /** By origin, the last `sync` that was made and that the folder's copy did not confirm in time. */
  private readonly unconfirmed = new Map<
    string,
    { callId: string; result: SyncResult; until: number }
  >();

  /** The media of this collection's documents on their way in. */
  readonly parts: Parts;

  /** The most bytes one part may have. */
  get partLimit(): number {
    return this.documentLimit;
  }

  /** The most bytes one document of a job may take, and about what one commit holds in memory. */
  private get documentLimit(): number {
    return Math.min(DOCUMENT_LIMIT, this.host.bodyLimit);
  }

  constructor(host: JobHost, o: StepOptions = {}) {
    this.host = host;
    this.o = o;
    this.parts = new Parts(
      host.store.dir,
      host.collection,
      (bytes) => host.store.room(bytes),
      async () => (await this.ledger()).home(),
    );
  }

  private ledger(): Promise<Ledger> {
    return this.host.store.ledger(true);
  }

  private get collection() {
    return this.host.collection;
  }

  /** Goes on with every waiting document of this collection, whichever program queued it. */
  start() {
    this.drive();
  }

  /** Starts no more of the jobs' work, and answers once the document in progress is done. */
  async rest(): Promise<void> {
    this.resting = true;
    this.wakeup.resolve();
    await this.running?.catch(() => {});
  }

  /** Starts no more of the jobs' work until it is called with `false`. */
  still(still: boolean) {
    if (this.stopping.signal.aborted) return;
    this.resting = still;
    if (!still) this.wake();
  }

  private resting = false;

  /**
   * Ends the document in progress too. It stays queued, and what was embedded of it in the vector
   * cache.
   */
  async cut(): Promise<void> {
    this.stopping.abort();
    this.cutting.abort();
    await this.stop();
  }

  private readonly cutting = new AbortController();

  /** Ends after the step in progress. What still waits stays in the ledger. */
  async stop(): Promise<void> {
    this.stopping.abort();
    this.wakeup.resolve();
    await this.running?.catch(() => {});
    this.alive?.release();
    this.alive = undefined;
  }

  async backlog() {
    const ledger = await this.host.store.ledger();
    const { waiting = 0, failed = 0, oldest } = ledger?.backlog() ?? {};
    return { states: { queued: waiting, failed }, oldest, stagedBytes: 0 };
  }

  async status(job: string): Promise<IngestJobStatus> {
    const status = await this.known(job);
    if (!status)
      throw new GroveIndexError("not_found", "Unknown job.", {
        hint: "Use an id that submit, sync or a large put returned.",
      });
    return status;
  }

  /**
   * A job with a removal is not done before the folder's copy in a bucket has the removal: until
   * then a restore of the copy would bring the document back. `lacking` of its documents are done
   * here and not in the copy that a save waits for: a lost disk would take them back.
   */
  private statusOf(
    counts: JobCounts,
    behind: boolean,
    lacking: { documents: number; removals: number },
  ): IngestJobStatus {
    const details = (counts.details ?? {}) as Details;
    // A paused job with nothing left to do has ended, as what it is.
    const control = counts.control === "paused" && !counts.waiting ? undefined : counts.control;
    const outcome =
      control ?? (counts.waiting || behind ? "running" : counts.failed ? "failed" : "committed");
    const failing = behind && !counts.waiting ? this.host.store.copy?.status().error : undefined;
    const copy = failing && withoutBucketText(failing);
    const blocked =
      outcome === "running"
        ? (copy ??
          this.blocked ??
          [...this.pauses.values()].find((p) => p.job === counts.job && p.blocked)?.blocked)
        : undefined;
    return {
      job: counts.job,
      collection: counts.collection,
      outcome,
      total: counts.total,
      ...(details.counts?.secretsRemoved && { secretsRemoved: details.counts.secretsRemoved }),
      embedded: 0,
      wordsOnly: counts.wordsOnly,
      // Another program can commit or publish between the two counts.
      committed: Math.max(0, counts.done - lacking.documents),
      removed: Math.max(0, (details.counts?.removed ?? 0) - lacking.removals),
      failed: counts.failed,
      superseded: counts.replaced,
      cancelled: counts.cancelled,
      ...(this.host.hosted
        ? details.price !== undefined && { price: details.price }
        : { price: { usd: 0 } }),
      ...(Object.fromEntries(COUNTED.map((name) => [name, details.counts?.[name] ?? 0])) as Pick<
        IngestJobStatus,
        (typeof COUNTED)[number]
      >),
      ...(details.unread?.length && {
        unread: details.unread.map(({ id, code, reason }) => ({
          id,
          code,
          message: reason
            ? speechMessages[reason]
            : `Part of the document could not be read (${code}).`,
        })),
      }),
      errors: counts.errors.map(({ id, error }) => ({ id, error: shown(fromLedger(error)) })),
      ...(blocked && { blocked }),
    };
  }

  /** As `status`, or undefined when there is no such job. */
  async known(job: string): Promise<IngestJobStatus | undefined> {
    const ledger = await this.host.store.ledger();
    const changing = await this.host.store.reindex?.jobStatus(job);
    if (changing) return changing;
    const counts = ledger?.job(job);
    // Where a save waits for the folder's copy, a job is done once the copy has all of its work
    // and a search here shows it.
    const copy = this.host.store.copy;
    const removals = ledger?.unpublishedRemovals(job).length ?? 0;
    if (!counts) return undefined;
    if (!copy?.savedInCopy)
      return this.statusOf(counts, removals > 0, { documents: 0, removals: 0 });
    const documents = ledger!.unpublishedOf(job);
    return this.statusOf(counts, documents > 0 || copy.lags(), { documents, removals });
  }

  /** Where a save waits for the folder's copy: answers once the copy holds what was written. */
  private async confirmed(wait?: CopyWait): Promise<void> {
    if (this.host.store.retired) throw retired();
    await this.host.store.copy?.confirmed(wait);
  }

  /** Refuses a write once another server has taken over the folder's copy in a bucket. */
  private admit() {
    const { copy, dir } = this.host.store;
    if (copy) copy.admitSave();
    // This program's save would be answered before the copy has it.
    else if (existsSync(join(dir, PUBLISHED)) && isServed(dir)) throw notWriter();
  }

  /**
   * Whether the folder's copy in a bucket lacks a removal of this job. A program that publishes
   * the copy does so first, and waits for the swap or for its first failure.
   */
  private async behind(job: string): Promise<boolean> {
    if (this.host.store.copy?.savedInCopy) return false;
    const ledger = await this.ledger();
    if (!ledger.unpublishedRemovals(job).length) return false;
    await this.host.store.copy?.reach();
    return ledger.unpublishedRemovals(job).length > 0;
  }

  async control(job: string, action: "pause" | "resume" | "cancel"): Promise<IngestJobStatus> {
    await this.status(job);
    const { reindex } = this.host.store;
    if (await reindex?.jobStatus(job)) {
      await reindex!.control(action);
      return this.status(job);
    }
    const ledger = await this.ledger();
    if (action === "cancel") {
      // With the step lock: no vector of a cancelled document is cached after this, and what was
      // cached of them while they were made is erased as a removed document's is.
      const { store } = this.host;
      const held = await store.hold();
      try {
        const taken = ledger.control(job, action);
        if (taken.seqs.length) {
          const id = randomUUID();
          const tree = this.collection;
          ledger.erasure(id, {
            id,
            at: Date.now(),
            rewrittenAt: 0,
            exactFragments: true,
            fragments: {},
            vectors: [],
            media: [],
            unused: true,
            unusedIn: [tree],
          } satisfies Removal);
          store.tendLater();
        }
        await this.drop(taken.files);
      } finally {
        await held.release();
      }
    } else await this.drop(ledger.control(job, action).files);
    await this.confirmed();
    this.wake();
    return this.status(job);
  }

  /** Resolves once the job is no longer running: it ended, or was paused. */
  wait(job: string, options: { signal?: AbortSignal } = {}): Promise<IngestJobStatus> {
    return settled(() => this.status(job), options);
  }

  private submitting = 0;

  async submit(request: IngestRequest): Promise<IngestJobStatus> {
    this.submitting++;
    try {
      return await this.submitDocuments(request);
    } finally {
      this.submitting--;
    }
  }

  private async submitDocuments(request: IngestRequest): Promise<IngestJobStatus> {
    this.admit();
    const { client, transcriber, runId, within } = request;
    const options: PutOptions = { ...(client && { client }), ...(transcriber && { transcriber }) };
    const seen = new Set<string>();
    const file: QueueFile = {
      options,
      documents: {},
      sourcePaths: {},
    };
    const works: Work[] = [];
    for (const original of [request.documents].flat()) {
      const secrets = this.host.removeSecrets ? new SecretRemoval() : undefined;
      const doc = secrets?.put(original) ?? original;
      if (seen.has(doc?.id))
        throw invalid(`Document id "${doc.id}" is given twice.`, { id: doc.id });
      seen.add(doc?.id);
      if (doc.collection !== undefined && doc.collection !== this.collection)
        throw invalid(
          `Document "${doc.id}" names collection "${doc.collection}", not "${this.collection}".`,
          { id: doc.id, collection: doc.collection },
        );
      if ("url" in doc || "sha256" in doc) {
        checkId(doc.id);
        if (!doc.mediaType)
          throw invalid(`Document "${doc.id}" needs a mediaType.`, { id: doc.id });
        if ("sha256" in doc && !this.o.blobs)
          throw invalid("Ingest by hash requires a blob source.", { id: doc.id });
        this.host.checkPut(doc.mediaType, options);
        file.documents[doc.id] = doc;
        works.push({
          id: doc.id,
          kind: "put",
          fields: doc.fields ?? {},
          details: { kind: "fetch", origin: PUSH_ORIGIN, ...secrets?.result } satisfies Facts,
        });
        continue;
      }
      const read = await readPut(doc, this.host.bodyLimit, within);
      this.host.checkPut(read.doc.mediaType, options);
      this.checkSize(doc.id, read.doc);
      file.documents[doc.id] = read.doc;
      if (read.sourcePath !== undefined) file.sourcePaths![doc.id] = read.sourcePath;
      works.push({
        id: doc.id,
        kind: "put",
        fields: read.doc.fields ?? {},
        details: {
          ...putFacts(doc),
          ...secrets?.result,
          ...(this.host.hosted &&
            isText(read.doc) &&
            lettersOf(read.doc, SHORT) <= SHORT && { short: true }),
        },
      });
    }
    if (!works.length) throw invalid("A job needs at least one document.");
    const job = await this.enqueue(works, file, {}, runId);
    await this.confirmed();
    return this.status(job);
  }

  /** As `Index.sync`, with the embedding and the removals left to the job it names. */
  async sync(request: SyncRequest, mcp = false): Promise<SyncResult> {
    const wait: CopyWait = {};
    for (;;) {
      try {
        const origin = this.host.originOf(request);
        const before = this.unconfirmed.get(origin);
        const known = before && Date.now() < before.until && before.callId === request.callId;
        const result = known ? before.result : await this.syncNow(request, wait, mcp);
        this.unconfirmed.delete(origin);
        try {
          await this.confirmed(wait);
        } catch (error) {
          if (!(error instanceof GroveIndexError) || error.code !== "unavailable") throw error;
          const until = Date.now() + UNCONFIRMED_MS;
          const { callId } = request;
          if (callId) this.unconfirmed.set(origin, { callId, result, until });
          const { code, message, hint, details } = error;
          throw new GroveIndexError(code, message, {
            ...(hint !== undefined && { hint }),
            details: { ...details, unconfirmed: true },
            cause: error,
          });
        }
        return result;
      } catch (error) {
        // A job that ended took a part with it: the request is looked at again, and lacks it now.
        if (!partWent(error)) throw error;
      }
    }
  }

  private async syncNow(given: SyncRequest, wait: CopyWait, mcp: boolean): Promise<SyncResult> {
    const { host } = this;
    this.admit();
    const secrets = host.removeSecrets ? new SecretRemoval() : undefined;
    if (secrets) given = secrets.sync(given);
    // A document that names a part this collection does not hold is listed without its content.
    const lacking = await this.parts.lacking(given.documents);
    const request: SyncRequest = {
      ...given,
      documents: await this.parts.reading(
        given.documents.map((doc) => {
          if (!lacking.has(doc.id)) return doc;
          const { content: _content, ...listed } = doc;
          return listed;
        }),
      ),
    };
    const missing = [...new Set([...lacking.values()].flat())];
    const unread: UnreadDocument[] = [];
    host.checkSync(request);
    const origin = host.originOf(request);
    const joining: IngestJobStatus[] = [];
    const { changes, needed, gone, pending } = await host.writing(async () => {
      if (request.rebuild) await host.store.dropDamaged?.();
      if (!request.rebuild) await host.assertSameEmbedder();
      const ledger = await this.ledger();
      const waiting = ledger.waiting(this.collection);
      const view = pendingView(host.store, waiting, host.store.reindex?.wanted(this.collection));
      const found = await host.listing(request, view);
      const { store } = stagedStore(host.store, (work) => work());
      await host.cacheSent(request, store);
      await host.checkSent(request, found.changes.stale, store);
      if (request.rebuild) await host.startOver(origin);
      const listed = new Set(request.documents.map((d) => d.id));
      const gone = await missingPaths(view, this.collection, origin, listed);
      // The comparison includes work that can still fail or be cancelled.
      const pending = waiting.filter(
        (row) => row.kind !== "patch" && factsOf(row).origin === origin,
      );
      if (mcp && pending.length) {
        // The pending view already credits these writes. A second index must wait
        // for them, except where this listing replaces them with different work.
        const replacing = new Set([...gone, ...found.changes.stale.map((doc) => doc.id)]);
        const jobs = new Set<string>();
        for (const row of pending) {
          if (replacing.has(row.id)) continue;
          jobs.add(row.job);
          if (this.pauses.get(row.seq)?.blocked) this.pauses.delete(row.seq);
        }
        for (const job of jobs) {
          const counts = ledger.job(job);
          if (counts) joining.push(this.statusOf(counts, false, { documents: 0, removals: 0 }));
        }
        if (jobs.size) this.wake();
      }
      if (!gone.length && !found.changes.stale.length && !pending.length)
        await recordBuild(host.store, this.collection, request.head);
      return { ...found, gone, pending };
    });
    const sent = new Map(request.documents.map((d) => [d.id, d]));
    const file: QueueFile = {
      options: {
        ...(request.vectorsBy && { vectorsBy: request.vectorsBy }),
        ...(request.transcriber !== undefined && { transcriber: request.transcriber }),
      },
      documents: {},
    };
    const works: Work[] = gone.map((id) => ({ id, kind: "remove", details: { origin } }));
    const parts: string[] = [];
    for (const doc of changes.stale) {
      const whole = sent.get(doc.id)!;
      if (whole.content === undefined) continue;
      // Its media goes to files of its own, so the queue file holds no more than its words.
      const readable = syncViews(whole, unread);
      if (!readable) continue;
      const kept = await this.parts.keep(readable);
      if (kept.problem) unread.push({ id: doc.id, ...kept.problem });
      this.checkSize(doc.id, kept.doc);
      const removed = secrets?.pendingFor(doc.id);
      file.documents[doc.id] = kept.doc;
      parts.push(...kept.files);
      works.push({
        id: doc.id,
        kind: "put",
        fields: doc.fields ?? {},
        details: {
          kind: "sync",
          ...(removed && { secretsRemoved: removed }),
          origin,
          version: kept.doc.version,
          meta: documentMeta(doc, host.fields),
        } satisfies Facts,
      });
    }
    if (works.length) {
      const writing = new Set(works.map((row) => row.id));
      const requires = pending.filter((row) => !writing.has(row.id)).map((row) => row.seq);
      const finish =
        needed.length || works.length !== gone.length + changes.stale.length
          ? undefined
          : { origin, head: request.head ?? "", ...(requires.length && { requires }) };
      const job = await this.enqueue(
        works,
        file,
        { ...(finish && { finish }) },
        undefined,
        [...new Set(parts)],
        wait,
      );
      return {
        job,
        ...(joining.length && { joining }),
        ...(needed.length && { needed }),
        ...(missing.length && { missing }),
        ...(unread.length && { unread }),
      };
    }
    return {
      ...(joining.length && { joining }),
      needed,
      written: 0,
      removed: 0,
      embeddedImages: 0,
      embeddedTexts: 0,
      embeddedAudio: 0,
      embeddedVideo: 0,
      transcribedS: 0,
      ...(missing.length && { missing }),
      ...(unread.length && { unread }),
    };
  }

  private checkSize(id: string, value: unknown) {
    const size = Buffer.byteLength(JSON.stringify(value));
    const limit = this.documentLimit;
    if (size > limit)
      throw new GroveIndexError("payload_too_large", `Document "${id}" is too large for a job.`, {
        hint:
          limit < DOCUMENT_LIMIT
            ? "Split it, or give the server more memory."
            : "Give its https URL, or its hash from the blob source.",
        details: { id, size, limit },
      });
  }

  /**
   * Queues a request as a job: its documents in a queue file first, then its ledger rows. The same
   * request is the same job while its result stands; later writes make it a new one.
   */
  private async enqueue(
    works: Work[],
    file: QueueFile,
    details: Details,
    runId?: string,
    parts: string[] = [],
    wait?: CopyWait,
  ): Promise<string> {
    const ledger = await this.ledger();
    const { collection } = this;
    if (this.host.removeSecrets) file.removeSecrets = true;
    const bytes = Buffer.from(JSON.stringify(file));
    const named = Object.keys(file.documents).length > 0;
    let request = runId;
    for (;;) {
      const job = sha256Hex(
        JSON.stringify([
          collection,
          works.map(({ id, kind, details }) => [id, kind, details]),
          named ? sha256Hex(bytes) : "",
          request ?? null,
          details.finish ?? null,
        ]),
      );
      const before = ledger.job(job);
      if (before) {
        const { seqs } = ledger.queue({ job, collection, documents: works });
        if (await this.stands(before, works, seqs)) return job;
        request = `${request ?? ""}#${seqs[0]}`;
        continue;
      }
      // A save is refused before it is confirmed. A removal always goes through.
      if (named) await this.host.store.room(2 * bytes.byteLength);
      // Where a save waits for the folder's copy, its parts are there before the job is recorded.
      await this.host.store.copy?.ahead(this.parts.sources(parts), wait);
      const name = named ? await this.host.store.queueFile(bytes) : undefined;
      await this.parts.name(parts);
      // A job that ends deletes its parts where the ledger stops naming them: so they are here.
      let queued: Queued | undefined;
      try {
        queued = ledger.write(() => {
          // Refused since it was admitted: what is recorded from then on would be lost.
          this.admit();
          this.parts.present(parts);
          return ledger.queue({
            job,
            collection,
            documents: works,
            ...(name && { file: name, parts }),
            details,
          });
        });
      } finally {
        if (!queued && name) await this.drop([name]);
      }
      // Another program queued the same request in between.
      await this.drop(queued.known && name ? [name] : queued.files);
      // The job keeps its parts now: as they arrived they are no longer needed.
      await this.parts.recorded(parts);
      this.wake();
      return job;
    }
  }

  /** Whether a job's result is still what the index holds: nothing failed or was written since. */
  private async stands(counts: JobCounts, works: Work[], seqs: number[]): Promise<boolean> {
    if (counts.failed || counts.cancelled || counts.replaced) return false;
    if (counts.waiting) return true;
    const wanted = this.host.store.reindex?.wanted(this.collection);
    if (works.some(({ id }) => wanted?.has(id))) return false;
    const stored = await this.host.store.storedSeqs(
      this.collection,
      works.map(({ id }) => id),
    );
    return works.every(({ id, kind }, i) =>
      kind === "remove" ? !stored.has(id) : stored.has(id) && stored.get(id)! <= seqs[i]!,
    );
  }

  /**
   * Deletes files that waiting work stopped naming. Each goes inside a transaction of the ledger
   * and only if nothing names it there: a part may be another job's by now.
   */
  private async drop(files: string[]) {
    if (!files.length) return;
    const ledger = await this.ledger();
    for (const name of files)
      ledger.write(() => {
        if (!ledger.named(name)) rmSync(join(this.host.store.dir, name), { force: true });
      });
  }

  /** The queue file of a waiting document. */
  private async load(row: Waiting, cache: ReadFiles): Promise<QueueFile> {
    let name = row.file!;
    let file = cache.get(name);
    if (!file) {
      let bytes: Buffer | undefined;
      while (!bytes)
        bytes = await readFile(join(this.host.store.dir, name)).catch(async () => {
          // An erasure writes it again under a new name while this program prepares without the lock.
          const now = (await this.ledger()).fileOf(row.seq);
          if (!now || now === name)
            throw new GroveIndexError("unavailable", "The submitted document is missing.");
          name = now;
          return undefined;
        });
      const format = queueFormat(bytes);
      if (!readsQueueFormat(format))
        throw new GroveIndexError(
          "index_format_unsupported",
          `The submitted document waits in format ${format}, which this version does not read.`,
          { hint: "It stays waiting for a version of GroveIndex that reads it." },
        );
      cache.room(bytes.length);
      file = JSON.parse(bytes.toString()) as QueueFile;
      cache.add(row.file!, file, bytes.length);
    }
    return file;
  }

  /**
   * Queues documents for a caller that waits for them, and answers once they are in the index.
   * `prepared` are the documents as the caller already converted them. This empties the list,
   * and keeps no more of them than one document may take: the rest is converted again.
   */
  async put(
    documents: { doc: PutDocument; sourcePath?: string }[],
    prepared: Prepared[],
    options: PutOptions,
  ): Promise<Saved> {
    this.admit();
    const file: QueueFile = {
      options,
      documents: {},
      sourcePaths: {},
      ...(this.host.removeSecrets && { removeSecrets: true }),
    };
    for (const { doc, sourcePath } of documents) {
      file.documents[doc.id] = doc;
      if (sourcePath !== undefined) file.sourcePaths![doc.id] = sourcePath;
    }
    const works = documents.map(
      ({ doc }): Work => ({
        id: doc.id,
        kind: "put",
        fields: doc.fields ?? {},
        details: putFacts(doc),
      }),
    );
    const { job, seqs } = (await this.queue(works, file, (seqs) => {
      let bytes = [...this.prepared.values()].reduce((sum, one) => sum + preparedBytes(one), 0);
      for (const [i, one] of prepared.splice(0).entries()) {
        bytes += preparedBytes(one);
        if (!this.prepared.size || bytes <= this.documentLimit) this.prepared.set(seqs[i]!, one);
      }
    }))!;
    const made = await this.settle(job, seqs);
    await this.confirmed();
    const saved: Saved = { written: [], unchanged: [], counts: {}, unread: [] };
    works.forEach(({ id }, i) => {
      const result = made[i];
      if (result === "unchanged") return saved.unchanged.push(id);
      // An unchanged document with warnings has a result too, but no output: nothing was written.
      (result && !result.output ? saved.unchanged : saved.written).push(id);
      if (!result) return;
      saved.unread.push(...result.unread);
      for (const [name, n] of Object.entries(result.counts))
        saved.counts[name as keyof Counts] = (saved.counts[name as keyof Counts] ?? 0) + n;
    });
    return saved;
  }

  /**
   * Patches or removes documents for a caller that waits, when no write was confirmed since it
   * chose them at `at`: else it answers nothing, and the caller chooses again. Answers how many
   * of them the index held at the commit. `whoever` removes them whichever origin added them.
   *
   * The change holds when it is answered, also while a save of a document waits: the indexed
   * document is changed in this step, and the waiting save is made with the patch, or not at all
   * after a removal.
   *
   * A removal waits for the folder's copy in a bucket, where it has one. When the copy does not
   * have the removal yet, the answer names its job, which is done once the copy has it.
   *
   * What is chosen of a waiting save is chosen and queued with the step lock held, which `release`
   * then lets go.
   */
  async change(
    chosen: Chosen[],
    at: number,
    fields?: Record<string, FieldValue>,
    whoever = false,
    release?: () => Promise<void>,
  ): Promise<{ changed: number; job?: string } | undefined> {
    this.admit();
    const works = chosen.map(
      ({ id, over, part }): Work => ({
        id,
        kind: fields ? "patch" : "remove",
        ...(fields && { fields }),
        ...(!fields && part === "held" && { beside: true }),
        details: {
          origin: PUSH_ORIGIN,
          ...(whoever && { whoever }),
          ...(over !== undefined && { over }),
          ...(part && { part }),
        } satisfies Facts,
      }),
    );
    const queued = await this.queue(works, undefined, undefined, at);
    if (!queued) return;
    await release?.();
    const made = await this.settle(queued.job, queued.seqs, false);
    await this.confirmed();
    const changed = made.filter((result, i) => result !== "unchanged" || chosen[i]?.counted).length;
    return { changed, ...(!fields && (await this.behind(queued.job)) && { job: queued.job }) };
  }

  /** As `steady`, for a read that a save, a patch or a removal makes before it is queued. */
  steady<T>(read: () => Promise<T>): Promise<T> {
    return this.host.store.steady(read);
  }

  /**
   * The waiting writes of this collection, by document: the fields it will hold once they are
   * committed, or that it will be gone. `at` is the ledger's last number then.
   */
  async pending(): Promise<{ at: number; documents: Map<string, Pending> }> {
    const ledger = await this.ledger();
    const [at, rows] = ledger.write(() => [ledger.last(), ledger.waiting(this.collection)]);
    return { at, documents: pendingOf(rows) };
  }

  /** One job for a caller that waits, under a name no other request has. */
  private async queue(
    works: Work[],
    file?: QueueFile,
    queued?: (seqs: number[]) => void,
    at?: number,
  ): Promise<{ job: string; seqs: number[] } | undefined> {
    const ledger = await this.ledger();
    const bytes = file && Buffer.from(JSON.stringify(file));
    if (bytes) await this.host.store.room(2 * bytes.byteLength);
    const name = bytes && (await this.host.store.queueFile(bytes));
    const job = randomUUID();
    // A save is this program's to prepare while it lives: no other program takes it.
    if (name && !this.stopping.signal.aborted)
      this.alive ??= holderLock(this.host.store.dir, this.holder);
    let added: Queued | undefined;
    try {
      added = ledger.write(() => {
        this.admit();
        if (at !== undefined && ledger.last() !== at) return;
        const queued = ledger.queue({
          job,
          collection: this.collection,
          documents: works,
          ...(name && { file: name }),
        });
        if (this.alive) ledger.claim(queued.seqs, this.holder);
        return queued;
      });
    } finally {
      // Refused, or chosen again: no row names the file.
      if (!added && name) await this.drop([name]);
    }
    if (!added) return;
    const { seqs, files } = added;
    for (const seq of seqs) this.waited.add(seq);
    queued?.(seqs);
    await this.drop(files);
    return { job, seqs };
  }

  /**
   * Runs steps until these documents have left the queue, its own first. Another program may do
   * its patches and removals meanwhile. Past the lock's timeout this takes back what still waits and
   * fails with `store_locked`; what was done meanwhile is a success. When nothing can be done
   * for them now, a caller that is not `patient` leaves them waiting.
   */
  private async settle(
    job: string,
    seqs: number[],
    patient = true,
  ): Promise<(Made | "unchanged" | undefined)[]> {
    const ledger = await this.ledger();
    const waiting = () => {
      const states = ledger.states(seqs);
      return seqs.filter((seq) => states.get(seq) === "waiting");
    };
    try {
      let idleSince: number | undefined;
      for (let left = waiting(); left.length; left = waiting()) {
        const worked = (await this.step({ only: left })) === true || (await this.step()) === true;
        if (worked) idleSince = undefined;
        else if (!patient) break;
        else {
          // What holds them up is not this program's to do: a paused job's earlier write.
          idleSince ??= performance.now();
          if (performance.now() - idleSince > this.host.store.lockTimeoutMs)
            throw new GroveIndexError(
              "store_locked",
              "An earlier write of the same documents is still waiting.",
              { hint: "Resume or cancel the job that holds it, then send this again." },
            );
          await sleep(ASK_MS);
        }
      }
    } catch (error) {
      // Not while another caller's commit carries them: what it writes is then done, and stands.
      const taken = await this.asking(async () => ledger.cancel(waiting()));
      await this.drop(taken.files);
      const stopped =
        this.stopping.signal.aborted &&
        !(error instanceof GroveIndexError && error.code !== "deadline_exceeded");
      const waited = error instanceof GroveIndexError && error.code === "store_locked";
      // Done meanwhile, by this program or another: the save stands.
      if (taken.seqs.length || !(stopped || waited)) {
        // Nothing of them stays for another caller's commit.
        for (const seq of seqs) {
          for (const kept of [this.results, this.prepared, this.took, this.kept]) kept.delete(seq);
          this.waited.delete(seq);
        }
        throw stopped
          ? new GroveIndexError("unavailable", "The index was closed before the write was made.", {
              hint: "Send it again: what is there already is not written twice.",
              cause: error,
            })
          : error;
      }
    }
    // What a killed program left waiting is finished by the next one that saves.
    this.drive();
    const states = ledger.states(seqs);
    // What another program's commit made of them is in the ledger.
    const missed = ledger.missedOf(seqs.filter((seq) => !this.results.has(seq)));
    const results = seqs.map((seq) => {
      const result = this.results.get(seq) ?? (missed.has(seq) ? "unchanged" : undefined);
      this.results.delete(seq);
      this.prepared.delete(seq);
      this.waited.delete(seq);
      this.took.delete(seq);
      this.kept.delete(seq);
      return states.get(seq) === "waiting" ? "unchanged" : result;
    });
    for (const [i, seq] of seqs.entries()) {
      const result = results[i];
      if (result && result !== "unchanged" && "error" in result) throw result.error;
      // Another program tried it. The ledger keeps the code, not the words.
      if (states.get(seq) === "failed")
        throw fromLedger(ledger.job(job)?.errors[0]?.error ?? { code: "unavailable" });
    }
    return results as (Made | "unchanged" | undefined)[];
  }

  private wake() {
    this.woken = true;
    this.wakeup.resolve();
    this.drive();
  }

  /** Whether there may be work that the running loop has not looked for yet. */
  private woken = false;

  private drive() {
    if (this.stopping.signal.aborted || this.resting) return;
    // The loop outlives the call that started it.
    this.running ??= finishChanges(() => endedBy(this.cutting.signal, () => this.run())).finally(
      () => {
        this.running = undefined;
        this.notifyIdle();
        this.leave();
        if (this.woken) this.drive();
      },
    );
  }

  private get preparationKey() {
    return this.host.store.dir + "\0" + this.collection;
  }

  /** Keep the original lock for the default collection. Never use a caller's
   * collection name as a path or remove a file another process may hold. */
  private async prepareLock() {
    const { dir } = this.host.store;
    if (this.collection === "default") return tryLock(dir, "prepare");
    const locks = join(dir, "prepare");
    if (await mkdir(locks, { recursive: true })) await syncFolders(dir, dir);
    return hold(join(locks, sha256Hex(this.collection) + ".lock"));
  }

  /** Give each runner for this collection a turn. */
  private next(): boolean {
    const key = this.preparationKey;
    const queue = queues.get(key) ?? [];
    queues.set(key, queue);
    if (!queue.includes(this)) queue.push(this);
    return queue[0] === this;
  }

  /** Lets the next runner's jobs go on. */
  private leave() {
    const key = this.preparationKey;
    const queue = queues.get(key)?.filter((saves) => saves !== this);
    if (queue?.length) queues.set(key, queue);
    else queues.delete(key);
    queue?.[0]?.wakeup.resolve();
  }

  /** One step at a time while documents wait. A step that fails is tried again later. */
  private async run() {
    let failures = 0;
    while (!this.stopping.signal.aborted && !this.resting) {
      this.wakeup = Promise.withResolvers<void>();
      this.woken = false;
      let wait: number | undefined;
      let busy = false;
      try {
        const worked = await this.step();
        if (worked === true || this.woken) {
          failures = 0;
          continue;
        }
        const next = Math.min(...Array.from(this.pauses.values(), (p) => p.at));
        // Another collection or program prepares its jobs. It may end before it has done these.
        if (worked === "busy") {
          busy = true;
          wait = PREPARE_ASK_MS;
        } else if (!Number.isFinite(next)) return;
        else wait = Math.max(1, next - Date.now());
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        void this.host.store.suspect(error);
        this.blocked = shown(
          error instanceof GroveIndexError
            ? error
            : new GroveIndexError("unavailable", "The index could not be written."),
        );
        wait = Math.min(RETRY_MS, 1000 * 2 ** failures++);
      }
      // Waiting to try again never keeps a process alive: the ledger remembers.
      const timer = setTimeout(this.wakeup.resolve, wait);
      timer.unref();
      this.waiting = !busy;
      if (this.waiting) this.notifyIdle();
      await this.wakeup.promise;
      this.waiting = false;
      clearTimeout(timer);
    }
  }

  /**
   * One step: takes waiting documents in the ledger's order under the step lock, makes their rows
   * in memory without it, and commits them under it. Answers whether there was anything to take,
   * or `busy` when another collection or program is preparing its jobs.
   */
  private async step(o: { only?: number[] } = {}): Promise<boolean | "busy"> {
    const { store } = this.host;
    // A folder nothing was saved to has no ledger, and looking makes none.
    if (!o.only && !(await store.ledger())) return false;
    const now = Date.now();
    for (const [seq, { at }] of this.pauses) if (at <= now) this.pauses.delete(seq);
    const asked = {
      skip: o.only ? [...this.pauses.keys()] : [...this.pauses.keys(), ...this.waited],
      collection: this.collection,
      holder: this.holder,
    };
    if (o.only) return store.savingStep(this.own(o.only, asked));
    let preparing: Held | undefined;
    {
      const ledger = await this.ledger();
      // The saves of a program that was killed are everybody's again.
      for (const holder of ledger.claimers())
        if (holder !== this.holder && holderEnded(store.dir, holder)) ledger.unclaim(holder);
      if (!ledger.take(1, asked).length && !ledger.owed(1, asked).length) {
        this.halfway = undefined;
        this.leave();
        return false;
      }
      if (!this.next()) return "busy";
      preparing = await this.prepareLock();
      if (!preparing) return "busy";
    }
    // What the loop does is a job's, and is counted as its own operation.
    const op = new Operation();
    op.work = "job";
    const jobs = new Set<string>();
    let held: { release(): Promise<void> } | undefined;
    try {
      return await operate(op, async () => {
        const ledger = await this.ledger();
        const first = ledger.take(1, asked)[0];
        if (!first || submitted(first)) return this.passes(ledger, asked, jobs, op);
        held = await store.hold({ signal: this.stopping.signal });
        const taken = await staged("queue", () => this.take(ledger, asked));
        if (!taken) return false;
        const { rows } = taken;
        for (const { job } of rows) jobs.add(job);
        const made = new Map<number, Made | "unchanged">();
        if (rows.some(({ kind }) => kind === "put")) {
          // Nothing else waits while these are converted and embedded.
          await held.release();
          held = undefined;
          await this.priced(ledger, rows);
          const prepare = async () => {
            const began = performance.now();
            const files = new ReadFiles(this.documentLimit);
            let bytes = 0;
            const ahead = new Map<number, Ahead>();
            const held = () => [...ahead.values()].reduce((sum, one) => sum + one.bytes, bytes);
            this.group = { written: false, last: false, longestMs: 0 };
            for (const [i, row] of rows.entries()) {
              // The rest is made in the next steps: what is made stays in memory for the commit.
              if (held() > this.documentLimit || this.group.last) break;
              if (this.stopping.signal.aborted || (this.resting && !o.only)) break;
              // Paused, cancelled or replaced since it was taken: nothing is spent on it.
              if (!ledger.take(1, { only: [row.seq], holder: this.holder }).length) {
                ahead.delete(row.seq);
                continue;
              }
              /** When the request that this one's texts were in failed. */
              let failedAt: number | undefined;
              try {
                const result = await staged("make", () =>
                  outside(async () => {
                    if (!ahead.has(row.seq)) {
                      const room = this.documentLimit - held();
                      try {
                        await this.askAhead(ledger, rows.slice(i), files, taken.known, ahead, room);
                      } catch (error) {
                        ahead.clear();
                        throw error;
                      }
                    }
                    const ready = ahead.get(row.seq);
                    // From here on it counts as what is made of it.
                    ahead.delete(row.seq);
                    if (ready?.failed) {
                      failedAt = ready.failed.at;
                      throw ready.failed.error;
                    }
                    return this.make(row, files, taken.known, true, ready);
                  }),
                );
                // A long one goes on in the next step.
                if (!result) break;
                made.set(row.seq, result);
                bytes += madeBytes(result);
              } catch (error) {
                // Ended with the index or by its caller, which is no fault of the document.
                if (this.stopping.signal.aborted || endSignal()?.aborted) break;
                // A reset dropped the tables it read: it is made again, and no try is counted.
                if (ledger.resets() !== taken.resets) continue;
                // The index is damaged, which is no fault of the document either.
                if (await store.suspect(error)) throw error;
                await this.failed(ledger, row, error, failedAt);
              }
            }
            // What is left goes to the cache before the commit, which may leave a save waiting.
            // The commit writes the vectors of its rows itself, and says what a full disk refuses.
            await this.cacheMade().catch(() => {
              this.halfway = undefined;
            });
            op.computeMs += performance.now() - began;
          };
          await prepare();
          held = await store.hold();
        } else for (const row of rows) made.set(row.seq, { counts: {}, unread: [] });
        await staged("commit", () => this.committed(ledger, taken, made));
        this.blocked = undefined;
        return true;
      });
    } catch (error) {
      op.outcome = error instanceof GroveIndexError ? error.code : "unavailable";
      if (!(error instanceof GroveIndexError)) op.failure = failureOf(error);
      throw error;
    } finally {
      await held?.release();
      preparing?.release();
      this.leave();
      for (const job of jobs) this.o.onStep?.(job, op);
      // Beside the saves, and only when some is due.
      await store.tendWhenDue().catch(() => {});
    }
  }

  /** Only the preparation work of the two passes contributes to computeS. */
  private async compute<T>(work: () => Promise<T>): Promise<T> {
    const op = operation()!;
    const began = performance.now();
    try {
      return await outside(work);
    } finally {
      op.computeMs += performance.now() - began;
    }
  }

  /** Coalesce a stream of small submissions without holding the writer lock. */
  private async words(
    ledger: Ledger,
    asked: { collection: string; skip: number[]; holder: string },
    jobs: Set<string>,
    vectorsFinished?: () => boolean,
  ): Promise<WordsBatch | undefined> {
    const { store } = this.host;
    let count = 0;
    let changed = performance.now();
    // A caller may have claimed more writes since the vector group began.
    const current = () => ({ ...asked, skip: [...this.waited, ...this.pauses.keys()] });
    for (;;) {
      const waiting = ledger.take(STEP_DOCUMENTS, current());
      if (!waiting.length || !submitted(waiting[0]!)) return;
      if (waiting.length === STEP_DOCUMENTS || this.stopping.signal.aborted) break;
      // A queue file may still be syncing to disk when the idle interval expires.
      // Give an active submit up to a second without progress to join the batch.
      if (waiting.length === count) {
        if (!this.submitting || performance.now() - changed >= 1000) break;
      } else {
        count = waiting.length;
        changed = performance.now();
      }
      await sleep(SUBMIT_IDLE_MS);
    }
    const taken = await staged("queue", () => locked(store, () => this.take(ledger, current())));
    // The model may have become free while we collected submissions or waited
    // for the lock. Leave this batch for the next step's one-commit path.
    if (!taken || vectorsFinished?.()) return;
    const { rows } = taken;
    await this.priced(ledger, rows);
    const files = new ReadFiles(this.documentLimit);
    const made = new Map<number, Made | "unchanged">();
    const separate = new Set<number>();
    let bytes = 0;
    // Keep a hosted request together even when a large document between
    // short texts would exhaust the words budget. Always take the head.
    const short = (row: Waiting) => {
      const facts = factsOf(row);
      return "short" in facts && facts.short;
    };
    const order =
      this.host.hosted && short(rows[0]!)
        ? rows.toSorted((a, b) => Number(!!short(b)) - Number(!!short(a)))
        : rows;
    for (const row of order) {
      jobs.add(row.job);
      if (this.stopping.signal.aborted || this.resting) break;
      if (bytes > this.documentLimit) break;
      try {
        const result = await staged("make", () =>
          this.compute(() => this.make(row, files, taken.known, false, undefined, [])),
        );
        if (!result) break;
        // Publishing words drops the queue files while hosted requests can still be running.
        // Remember which inputs must be embedded separately while the file is open.
        const sent = row.file && files.get(row.file)?.documents[row.id];
        if (sent && !isText(sent)) separate.add(row.seq);
        made.set(row.seq, result);
        if (result !== "unchanged") {
          let size = 0;
          for (const { text = "", searchText = "" } of result.output?.rows ?? [])
            size += Buffer.byteLength(text) + Buffer.byteLength(searchText);
          for (const piece of result.deferred ?? []) {
            if (piece.content instanceof Uint8Array) size += piece.content.byteLength;
            else if (piece.modality !== "text" && piece.read) size += this.documentLimit;
            for (const space of this.host.spaces)
              if (indexedInputs(space, this.host.spaces).includes(piece.modality))
                size += space.dimension * 4;
          }
          result.vectorBytes = size;
          bytes += size;
        }
      } catch (error) {
        if (this.stopping.signal.aborted || endSignal()?.aborted) break;
        if (await store.suspect(error)) throw error;
        await this.failed(ledger, row, error);
      }
    }
    return { taken, made, separate, bytes };
  }

  /** A text input can be read back from its row. Only the media needs a queue file. */
  private async retain(row: Waiting, result: Made) {
    const media = result.deferred?.filter((p) => p.modality !== "text");
    if (!media?.length) return;
    const kept = await this.parts.keep({
      id: row.id,
      uri: result.output!.rows[0]!.uri,
      version: result.output!.source.version,
      content: {
        sha256: result.output!.source.sha256,
        views: media.map((p) => ({
          view: p.view,
          kind: p.kind,
          sha256: p.sha256,
          read: async () =>
            (p.content as Uint8Array | undefined) ?? (await p.read?.()) ?? new Uint8Array(),
        })),
      },
    });
    const file = await this.host.store.queueFile(
      Buffer.from(JSON.stringify({ documents: { [row.id]: kept.doc } })),
    );
    await this.parts.name(kept.files);
    result.media = { file, parts: kept.files };
  }

  /** Both passes belong to this hold of prepare. While the model works, wake on a local
   * submission or check the ledger for another program's submissions. */
  private async passes(
    ledger: Ledger,
    asked: { collection: string; skip: number[]; holder: string },
    jobs: Set<string>,
    op: Operation,
  ) {
    const { store } = this.host;
    // One step can write several batches. Count the time inside the lock together,
    // leaving the waits for callers and for the lock in their own stages.
    const commit = { stage: "commit" as const, seconds: 0 };
    const publishJob = (write: () => Promise<void>) =>
      this.turn(this.asking, () =>
        locked(store, async () => {
          const began = performance.now();
          try {
            await write();
          } finally {
            if (!op.stages.includes(commit)) op.stages.push(commit);
            commit.seconds += (performance.now() - began) / 1000;
          }
        }),
      );
    const first = ledger.owed(1, asked).length ? undefined : await this.words(ledger, asked, jobs);
    const publish = async ({ taken, made }: WordsBatch) => {
      for (const row of taken.rows) {
        const result = made.get(row.seq);
        if (result && result !== "unchanged") await this.retain(row, result);
      }
      await publishJob(() => this.committed(ledger, taken, made));
      for (const result of made.values())
        if (result !== "unchanged" && result.media) {
          await this.parts.recorded(result.media.parts);
          await this.drop([result.media.file, ...result.media.parts]);
        }
    };
    const waiting = (skip: number[] = []) =>
      ledger.take(1, { ...asked, skip: [...asked.skip, ...skip] })[0];
    const fresh =
      first?.taken.rows.filter(({ seq }) => {
        const result = first.made.get(seq);
        return result && result !== "unchanged" && result.deferred;
      }) ?? [];
    // A wake during collection belongs to this batch. Only later work cuts its grace period short.
    this.wakeup = Promise.withResolvers<void>();
    const fast =
      first &&
      fresh.length &&
      (fresh.length === 1 || first.bytes <= this.documentLimit) &&
      !waiting([...first.made.keys()]) &&
      !ledger.owed(1, asked).length
        ? first
        : undefined;
    if (first && !fast) await publish(first);
    // Only the combined commit must precede the next words batch. After it,
    // neither publishing nor refilling a vector group waits for transcription.
    const start = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    let finished = false;
    let preparing = false;
    const drain = async () => {
      let initial = fast;
      do {
        const current = { ...asked, skip: [...this.waited, ...this.pauses.keys()] };
        if (!initial && !ledger.owed(1, current).length) return;
        await this.vectorGroup(
          ledger,
          current,
          jobs,
          publishJob,
          initial ? { batch: initial, fresh, publish } : undefined,
          start.resolve,
          () => {
            finished = true;
          },
        );
        initial = undefined;
        finished = false;
      } while (preparing && !this.resting && !this.stopping.signal.aborted);
    };
    const draining = drain().finally(() => {
      finished = true;
      start.resolve();
      end.resolve();
    });
    draining.catch(() => {});
    try {
      await start.promise;
      while (!finished && !this.stopping.signal.aborted && !this.resting) {
        this.wakeup = Promise.withResolvers<void>();
        preparing = true;
        const batch = await this.words(ledger, asked, jobs, () => finished);
        preparing = false;
        if (batch) await publish(batch);
        else {
          const timer = setTimeout(this.wakeup.resolve, PREPARE_ASK_MS);
          try {
            await Promise.race([end.promise, this.wakeup.promise]);
          } finally {
            clearTimeout(timer);
          }
        }
      }
    } finally {
      preparing = false;
      await draining;
    }
    return true;
  }

  private async vectorGroup(
    ledger: Ledger,
    asked: { collection: string; skip: number[]; holder: string },
    jobs: Set<string>,
    publishJob: (write: () => Promise<void>) => Promise<void>,
    combined:
      | {
          batch: WordsBatch;
          fresh: Waiting[];
          publish: (batch: WordsBatch) => Promise<void>;
        }
      | undefined,
    startWords: () => void,
    finished: () => void,
  ) {
    const { store } = this.host;
    const fast = combined?.batch;
    // Charge inputs before reading any rows. Old ledgers have no estimate.
    let room = this.documentLimit;
    const sizeOf = (row: Waiting) =>
      (row.details as { vectorBytes?: number } | undefined)?.vectorBytes ?? this.documentLimit;
    let through = 0;
    const resets = ledger.resets();
    const rows = combined
      ? [...Map.groupBy(combined.fresh, (row) => row.job).values()].reverse().flat()
      : await staged("queue", () =>
          locked(store, async () => {
            await this.host.assertSameEmbedder();
            const selected: Waiting[] = [];
            for (const row of ledger.owed(STEP_DOCUMENTS, asked)) {
              const size = sizeOf(row);
              if (selected.length && size > room) continue;
              selected.push(row);
              room -= size;
              if (room <= 0) break;
            }
            return selected;
          }),
        );
    if (!rows.length) return;
    if (fast) room -= fast.bytes;
    for (const row of rows) {
      through = Math.max(through, row.seq);
      jobs.add(row.job);
    }
    const inputs = new Map<number, Piece[]>();
    const load = async (rows: Waiting[]) => {
      const remake = await Remake.of(
        store,
        this.collection,
        rows.map((row) => row.id),
        this.host.spaces,
        undefined,
        undefined,
        { submitted: true },
      );
      const docs = remake.documents;
      for (const row of rows) inputs.set(row.seq, docs.get(row.id) ?? []);
    };
    if (fast) {
      for (const { seq } of rows) {
        const result = fast.made.get(seq) as Made;
        inputs.set(
          seq,
          result.deferred!.map((piece, i) => ({ ...piece, keyView: result.output!.rows[i]!.key })),
        );
      }
    } else await load(rows);
    const completed = new Map<number, Awaited<ReturnType<FolderSaves["vectors"]>>>();
    const errors = new Map<number, unknown>();
    const failedAt = new Map<number, number>();
    const group = Promise.withResolvers<void>();
    this.group = { written: false, last: false, longestMs: 0 };
    const files = new ReadFiles(this.documentLimit);
    const work = async () => {
      const ahead = new Map<number, Ahead>();
      for (let i = 0; i < rows.length; i++) {
        if (
          this.stopping.signal.aborted ||
          this.resting ||
          this.group.last ||
          resets !== ledger.resets()
        )
          break;
        // Give new words a turn without committing a partial group. Alternate
        // with the backlog so a continuous stream cannot displace all of it.
        if (i % 2 && !ahead.size && room > 0 && ledger.last() > through) {
          const latest = ledger.owed(1, asked)[0];
          if (latest && latest.seq > through && sizeOf(latest) <= room) {
            through = latest.seq;
            room -= sizeOf(latest);
            jobs.add(latest.job);
            if (rows.length === STEP_DOCUMENTS) inputs.delete(rows.pop()!.seq);
            rows.splice(i, 0, latest);
            await load([latest]);
          }
        }
        const row = rows[i]!;

        // Let callers take or commit their step first. Their separate preparation
        // slot can be held by a model call for the whole time this job runs.
        if (this.waited.size) await this.asking(async () => {});
        if (ledger.paused(row.job)) continue;
        const state = ledger.states([row.seq]).get(row.seq);
        if (state !== "waiting" && state !== "wordsOnly") continue;
        try {
          const pieces = inputs.get(row.seq)!;
          if (row.file && !fast?.made.has(row.seq)) {
            const doc = await queuedDocument(
              store.dir,
              (await this.load(row, files)).documents[row.id] as SyncDocument,
            );
            for (const piece of pieces)
              if (piece.modality !== "text")
                piece.read = doc.content?.views.find((v) => v.sha256 === piece.sha256)?.read;
          }
          const began = this.now();
          const result = await endedBy(this.stopping.signal, () =>
            this.compute(async () => {
              if (!ahead.has(row.seq))
                await this.askAhead(
                  ledger,
                  rows.slice(i),
                  files,
                  { held: new Map(), embedders: [] },
                  ahead,
                  this.documentLimit,
                  (r) => (fast?.separate.has(r.seq) ? undefined : inputs.get(r.seq)),
                );
              const ready = ahead.get(row.seq);
              if (ready?.failed) {
                failedAt.set(row.seq, ready.failed.at);
                throw ready.failed.error;
              }
              return this.vectors(row, pieces, resets, ready);
            }),
          );
          completed.set(row.seq, result);
          await this.cache(row.seq, result.fresh, this.now() - began, !ahead.has(row.seq));
          if (this.group.written) group.resolve();
        } catch (error) {
          if (this.stopping.signal.aborted || endSignal()?.aborted) break;
          if (await store.suspect(error)) throw error;
          errors.set(row.seq, error);
          group.resolve();
        }
      }
    };
    const vectors = work()
      .finally(() => {
        if (!ledger.owed(1, { ...asked, skip: [...asked.skip, ...rows.map((r) => r.seq)] }).length)
          finished();
      })
      .then(() => this.cacheMade())
      .finally(group.resolve);
    vectors.catch(() => {});
    try {
      if (combined && fast) {
        const timer = setTimeout(group.resolve, CACHE_WORK_MS);
        await Promise.race([group.promise, this.wakeup.promise]);
        clearTimeout(timer);

        for (const [seq, { updates, counts, vectors, whole }] of completed) {
          const result = fast.made.get(seq) as Made;
          const output = result.output!;
          const segments: Row[] = [];
          for (const [i, update] of updates.entries()) {
            const source = output.rows[i]!;
            source.vectors = update.vectors;
            for (const segment of update.segments) {
              const { anchor: _, ...own } = source;
              segments.push({ ...own, ...segment });
            }
          }
          output.rows.push(...segments);
          result.whole = whole;
          output.vectors = vectors;
          Object.assign(result.counts, counts);
          delete result.deferred;
          completed.delete(seq);
        }
        await combined.publish(fast);
      }
      startWords();
    } finally {
      await vectors;
    }
    if (completed.size || errors.size)
      await publishJob(async () => {
        if (ledger.resets() !== resets) return;
        const live = ledger.owed(rows.length, { ...asked, only: rows.map((r) => r.seq) });
        const updates: Awaited<ReturnType<FolderSaves["vectors"]>>["updates"] = [];
        const seqs = new Map<string, number>();
        const done: Waiting[] = [];
        for (const row of live) {
          const error = errors.get(row.seq);
          if (error) {
            await this.failed(ledger, row, error, failedAt.get(row.seq));
            continue;
          }
          const result = completed.get(row.seq);
          if (!result) continue;
          done.push(row);
          updates.push(...result.updates);
          for (const { key } of result.updates) seqs.set(key, saveStamp(row));
        }
        if (!done.length) return;
        await this.host.assertSameEmbedder();
        await store.mergeVectors(updates, seqs);
        store.reindex?.sent(
          this.collection,
          done.filter((r) => completed.get(r.seq)!.whole).map((r) => r.id),
        );
        const files = ledger.write(() => {
          for (const { job, seq } of done) {
            const details = (ledger.job(job)?.details ?? {}) as Details;
            const counts = { ...details.counts };
            for (const name of COUNTED)
              counts[name] = (counts[name] ?? 0) + (completed.get(seq)!.counts[name] ?? 0);
            ledger.describe(job, { ...details, counts });
          }
          return ledger.done(done.map((r) => r.seq)).files;
        });
        await this.drop(files);
        store.copy?.soon();
      });
    if (!errors.size && !this.pauses.size) this.blocked = undefined;
  }

  private async vectors(row: Waiting, pieces: Piece[], resets: number, ahead?: Ahead) {
    const { store: base, spaces } = this.host;
    const { store, staged } = stagedStore(base, (write) => locked(base, write));
    const counts = {
      embeddedTexts: ahead?.embedded ?? 0,
      embeddedAudio: 0,
      embeddedVideo: 0,
      embeddedImages: 0,
    };
    for (const [key, all] of ahead?.vectors ?? []) await store.cacheVectors(key, [...all.values()]);
    const cached = new Set<Float32Array>();
    for (const all of ahead?.vectors.values() ?? [])
      for (const v of all.values()) cached.add(v.vec);
    const kept: RefreshOptions["kept"] = async (key, made) => {
      for (const v of made) cached.add(v.vec);
      await this.keep([
        {
          seq: row.seq,
          resets,
          vectors: new Map([[key, new Map(made.map((v) => [vecKey(v.sha256, v.view), v]))]]),
        },
      ]);
    };
    const { asked, bySpace, fresh } = await embedPieces(
      { store, tree: this.collection, embedders: spaces, kept, checkpointLocal: true },
      pieces,
      counts,
    );
    for (const [key, all] of fresh) await store.cacheVectors(key, all);
    counts.embeddedTexts += await storeCanaries(store, spaces, kept);
    const whole = await this.forNext(store, pieces, kept);
    const updates = pieces.map((p) => ({
      key: p.keyView,
      vectors: vectorsOf(p, spaces, bySpace),
      segments: segmentsOf(p, asked),
    }));
    const uncached = new Map(
      [...staged.vectors].map(([key, all]) => [
        key,
        new Map([...all].filter(([, v]) => !cached.has(v.vec))),
      ]),
    );
    return { updates, whole, counts: counts as Counts, vectors: staged.vectors, fresh: uncached };
  }

  /**
   * A caller's step for its own writes `only`. The index is read for them, and for every other
   * caller's write of this program that waits then, in one hold of the step lock. The caller
   * makes its own saves without the lock, one caller after another, so no save waits for another
   * caller's document. Then one commit writes its rows with every save the other callers have
   * made by then, and their patches and removals. A caller whose rows another one's commit wrote
   * takes its result and asks for no lock.
   */
  private async own(
    only: number[],
    asked: { skip: number[]; collection: string; holder: string },
  ): Promise<boolean> {
    const { store } = this.host;
    const ledger = await this.ledger();
    const op = operation() ?? new Operation();
    return operate(op, async () => {
      const mine = () => only.flatMap((seq) => this.took.get(seq) ?? []);
      const unmade = () =>
        mine().filter(({ row }) => row.kind === "put" && !this.kept.has(row.seq));
      const made = new Map<number, Made | "unchanged">();
      /** The commit, with the step lock held. */
      const write = async () => {
        // Keep earlier patches with this caller even if the commit fills up or retries alone.
        const primary = mine();
        const own = new Set(only);
        const patches = new Map(
          primary.filter(({ row }) => row.kind === "patch").map(({ row }) => [row.id, row.seq]),
        );
        for (const entry of this.took.values()) {
          const { row } = entry;
          if (row.kind === "patch" && row.seq < (patches.get(row.id) ?? 0) && !own.has(row.seq)) {
            primary.push(entry);
            own.add(row.seq);
          }
        }
        primary.sort((a, b) => a.row.seq - b.row.seq);
        const others = [...this.took.entries()].flatMap(([seq, entry]) =>
          !own.has(seq) && (entry.row.kind !== "put" || this.kept.has(seq)) ? [entry] : [],
        );
        const commit = async (group: { row: Waiting; taken: Taken }[]) => {
          if (!group.length) return;
          const rows = this.once(group.map(({ row }) => row).sort((a, b) => a.seq - b.seq));
          const results = new Map<number, Made | "unchanged">();
          for (const { seq, kind } of rows) {
            const result = kind === "put" ? (made.get(seq) ?? this.kept.get(seq)) : undefined;
            if (kind !== "put") results.set(seq, { counts: {}, unread: [] });
            else if (result) results.set(seq, result);
          }
          const judged = new Map(group.flatMap(({ taken }) => [...taken.judged]));
          const { known, resets } = group[0]!.taken;
          try {
            await this.committed(ledger, { rows, known, judged, resets }, results);
          } finally {
            // A row that still waits is read again by the next take.
            for (const { seq } of rows) this.took.delete(seq);
          }
        };
        try {
          let bytes = primary.reduce((sum, { row }) => sum + madeBytes(this.kept.get(row.seq)), 0);
          const more = others
            .sort((a, b) => a.row.seq - b.row.seq)
            .filter(({ row }) => {
              bytes += madeBytes(this.kept.get(row.seq));
              return bytes <= this.documentLimit;
            });
          await commit([...primary, ...more].slice(0, STEP_DOCUMENTS));
        } catch (error) {
          // Damage is told to this caller: the rows may be written, and then the next try would pass.
          if (!others.length || isDamage(error)) throw error;
          // Each caller gets its own error: this one commits its own, and the others theirs.
          await commit(primary);
        }
      };
      let wrote = false;
      if (mine().length < only.length)
        await this.turn(this.asking, async () => {
          if (mine().length === only.length) return;
          const held = await store.hold({ signal: this.stopping.signal });
          try {
            // Oldest first, as many as a step takes, until this caller's are among them.
            while (!mine().length) {
              const waiting = [...this.waited].filter((seq) => !this.took.has(seq));
              const taken = await staged("read", () =>
                this.take(ledger, asked, [...new Set([...only, ...waiting])]),
              );
              if (!taken?.rows.some(({ seq }) => !this.took.has(seq))) break;
              for (const row of taken.rows) this.took.set(row.seq, { row, taken });
            }
            // A patch or a removal is made in the hold that took it.
            if (mine().length && !unmade().length) {
              await write();
              wrote = true;
            }
          } finally {
            await held.release();
          }
        });
      // An earlier write of the same documents still waits.
      if (!wrote && !mine().length) return false;
      const puts = wrote ? [] : unmade();
      if (puts.length)
        // The callers' saves are made one after another, beside the one step of the jobs: the
        // models hold the work of two steps at most.
        await this.turn(this.callers, async () => {
          const began = performance.now();
          const files = new ReadFiles(this.documentLimit);
          for (const { row, taken } of puts) {
            this.stopping.signal.throwIfAborted();
            // Replaced or taken back since it was taken: nothing is spent on it.
            if (!ledger.take(1, { only: [row.seq], holder: this.holder }).length) continue;
            try {
              const result = await staged("make", () =>
                outside(() => this.make(row, files, taken.known, false)),
              );
              if (result) made.set(row.seq, result);
            } catch (error) {
              // Ended with the index or by its caller, which is no fault of the document.
              if (this.stopping.signal.aborted || endSignal()?.aborted) throw error;
              // A reset dropped the tables it read: it is taken and made again.
              if (ledger.resets() !== taken.resets) this.took.delete(row.seq);
              else await this.failed(ledger, row, error);
            }
          }
          op.computeMs += performance.now() - began;
        });
      // What is made is there for the next commit of a caller: this one's, or one before it.
      for (const [seq, result] of made)
        if (result !== "unchanged" && result.output) this.kept.set(seq, result);
      const left = () => {
        const states = ledger.states(only);
        return only.some((seq) => states.get(seq) === "waiting" && this.took.has(seq));
      };
      if (!wrote)
        await this.turn(this.asking, async () => {
          if (!left()) return;
          const held = await store.hold();
          try {
            await write();
          } finally {
            await held.release();
          }
        });
      this.blocked = undefined;
      // Beside the saves, and only when some is due.
      await store.tendWhenDue().catch(() => {});
      return true;
    });
  }

  /** The commit of a step's rows, and what goes through on a full disk when it fails. */
  private async committed(ledger: Ledger, taken: Taken, made: Map<number, Made | "unchanged">) {
    const { rows, read } = await staged("read", () => this.ready(ledger, taken, made));
    try {
      await finishChanges(() => this.commit(ledger, rows, made, read));
    } catch (error) {
      if (!(error instanceof GroveIndexError && error.code === "disk_full")) throw error;
      // A removal goes through on a full disk: it writes nothing new.
      const removals = ledger
        .waiting(this.collection)
        .filter(({ kind }) => kind === "remove")
        .map(({ seq }) => seq);
      const free = ledger.take(STEP_DOCUMENTS, { collection: this.collection, only: removals });
      await this.commit(ledger, free, new Map());
      throw error;
    }
  }

  /**
   * Takes the step's documents, with the step lock held, and reads what the index holds of them.
   * A caller's own step also takes the patches and removals that its saves wait for.
   */
  private async take(
    ledger: Ledger,
    asked: { skip: number[]; collection: string; holder: string },
    only?: number[],
  ): Promise<Taken | undefined> {
    const { store } = this.host;
    if (this.kept.size) {
      const states = ledger.states([...this.kept.keys()]);
      for (const seq of this.kept.keys()) if (states.get(seq) !== "waiting") this.kept.delete(seq);
    }
    const taken = ledger.take(STEP_DOCUMENTS, {
      ...asked,
      ...(only && { only: [...only, ...ledger.beside(only, "before")], together: true }),
    });
    if (!taken.length) return;
    const rows = this.once(
      only ? taken : taken.filter((row) => submitted(row) === submitted(taken[0]!)),
    );
    const embedders = await this.host.assertSameEmbedder();
    const puts = rows.filter(({ kind }) => kind === "put").map(({ id }) => id);
    const held = [...(await store.heldDocuments(this.collection, puts))];
    // A failed or cancelled vector pass leaves a matching source behind. Its write
    // number still identifies the unfinished save even after it left the queue.
    const states = ledger.states(held.map(([, { seq }]) => seq));
    const incomplete = new Set(
      held.flatMap(([id, { seq }]) => {
        const state = states.get(seq);
        return state === "failed" || state === "cancelled" ? [id] : [];
      }),
    );
    return {
      rows,
      known: { incomplete, held: new Map(held.map(([id, { source }]) => [id, source])), embedders },
      judged: new Map(held.map(([id, { seq }]) => [id, seq])),
      resets: ledger.resets(),
    };
  }

  /** One write of a document in a step: a removal is not held up by one before it. */
  private once(taken: Waiting[]): Waiting[] {
    const first = new Map<string, Waiting>();
    for (const row of taken) if (row.kind !== "put" && !first.has(row.id)) first.set(row.id, row);
    return taken.filter((row) => {
      const earlier = first.get(row.id);
      return !earlier || earlier === row || (earlier.kind === "patch" && row.kind === "patch");
    });
  }

  /**
   * What of a step's documents its commit writes, with the step lock held again. The patches and
   * removals that were queued for its saves while they were made are committed first. Then each
   * save is read again: it is left waiting when its job was paused, when a patch or removal of it
   * still waits, or when it was found unchanged against a document that was written since. What
   * was made of a caller's save that waits is kept for its commit. What it read last of the index
   * holds for the commit that follows in the same hold.
   */
  private async ready(
    ledger: Ledger,
    taken: Taken,
    made: Map<number, Made | "unchanged">,
  ): Promise<{ rows: Waiting[]; read?: Read }> {
    const rows = taken.rows.filter(({ seq }) => made.has(seq));
    const puts = rows.filter(({ kind }) => kind === "put");
    if (!puts.length) return { rows };
    const embedders = await this.host.assertSameEmbedder();
    const seqs = puts.map(({ seq }) => seq);
    for (;;) {
      const later = ledger.beside(seqs, "after");
      const first = later.length
        ? this.once(ledger.take(STEP_DOCUMENTS, { collection: this.collection, only: later }))
        : [];
      if (!first.length) break;
      await this.commit(ledger, first, new Map());
    }
    const states = ledger.states(seqs);
    const now = new Map(
      ledger
        .take(seqs.length, { collection: this.collection, only: seqs, holder: this.holder })
        .map((row) => [row.seq, row]),
    );
    const held = await this.host.store.heldDocuments(
      this.collection,
      rows.map(({ id }) => id),
    );
    const ready = rows.flatMap((row) => {
      // Settled meanwhile: the commit changes nothing for it, and tells its caller.
      if (row.kind !== "put" || states.get(row.seq) !== "waiting") return [row];
      const result = made.get(row.seq)!;
      const output = result !== "unchanged" && result.output;
      const fresh = now.get(row.seq);
      if (fresh && (output || held.get(row.id)?.seq === taken.judged.get(row.id))) return [fresh];
      // A job's save has its vectors in the vector cache, and is made again from them: nothing
      // of it stays in memory while it waits, which a paused job does until somebody resumes it.
      if (output && this.waited.has(row.seq)) this.kept.set(row.seq, result);
      return [];
    });
    return { rows: ready, read: { held, embedders } };
  }

  /** The hosted work of a job is priced before any of it is spent. */
  private async priced(ledger: Ledger, rows: Waiting[]) {
    if (!this.host.hosted) return;
    jobs: for (const job of new Set(rows.map((row) => row.job))) {
      const details = (ledger.job(job)?.details ?? {}) as Details;
      if (details.price !== undefined) continue;
      const files = new ReadFiles(this.documentLimit);
      let price: Price = { usd: 0 };
      for (const row of ledger.waiting(this.collection)) {
        if (row.job !== job || row.kind !== "put" || price === "unknown") continue;
        try {
          const one = await outside(async () => {
            const { doc, loaded } = await this.read(row, files);
            return this.host.price(doc, loaded);
          });
          price = one === "unknown" ? one : { usd: price.usd + one.usd };
        } catch (error) {
          if (endSignal()?.aborted) throw error;
          // The version that can read the job prices it.
          if (newer(error)) continue jobs;
          // The document itself fails with this error, or succeeds at a price not known now.
          price = "unknown";
        }
      }
      ledger.describe(job, { ...details, price });
    }
  }

  /**
   * A document that failed for good may have vectors in the cache that no document uses. They go
   * with the next rewrite, or once the record is `REPLACED_KEEP_MS` old, as the earlier version
   * of a document that was saved again does.
   */
  private leftBehind(ledger: Ledger) {
    const tree = this.collection;
    const id = randomUUID();
    ledger.erasure(id, {
      id,
      at: Date.now(),
      rewrittenAt: 0,
      exactFragments: true,
      fragments: {},
      vectors: [],
      media: [],
      unused: true,
      unusedIn: [tree],
      replaced: true,
    } satisfies Removal);
  }

  /**
   * Counts a try that failed, unless the service was busy or down. A document of a waiting caller
   * fails at once; a job's is tried again. Those that failed together `at` once are tried again
   * together.
   */
  private async failed(ledger: Ledger, row: Waiting, error: unknown, at = Date.now()) {
    if (!refusedMedia(error) && lacking(error) && !this.waited.has(row.seq)) {
      // Another program has what this one lacks. No try is counted.
      this.pauses.set(row.seq, { at: at + RETRY_MS, job: row.job, blocked: shown(typed(error)) });
      return;
    }
    const direct = this.waited.has(row.seq);
    const busy = busyFor(error);
    const again = !refusedMedia(error) && !direct && (busy !== undefined || row.tries + 1 < TRIES);
    if (direct) this.results.set(row.seq, { error });
    await this.drop(
      ledger.write(() => {
        if (!again) this.leftBehind(ledger);
        return ledger.fail(row.seq, failureFor(error), again, busy === undefined).files;
      }),
    );
    if (again)
      this.pauses.set(row.seq, {
        at: at + (busy ?? 1000 * 2 ** row.tries),
        job: row.job,
        ...(busy !== undefined && { blocked: shown(typed(error)) }),
      });
    const op = operation();
    if (op) {
      op.outcome = typed(error).code;
      if (op.outcome === "rate_limited") op.pauses++;
    }
  }

  /** A waiting put as a document to convert: from this program's memory, or from its queue file. */
  private async read(row: Waiting, files: ReadFiles): Promise<Prepared> {
    return this.prepared.get(row.seq) ?? staged("convert", () => this.convert(row, files));
  }

  private async convert(row: Waiting, files: ReadFiles): Promise<Prepared> {
    const { host } = this;
    const facts = factsOf(row);
    if (!row.file) throw new GroveIndexError("unavailable", "The submitted document is missing.");
    const file = await this.load(row, files);
    const sent = file.documents[row.id];
    if (!sent) throw new GroveIndexError("unavailable", "The submitted document is missing.");
    const secrets = host.removeSecrets || file.removeSecrets ? new SecretRemoval() : undefined;
    const canonical = async (doc: PutDocument): Promise<Prepared> => {
      const { source, loaded, warnings } = await canonicalizePut(
        secrets?.put(doc) ?? doc,
        host.fields,
        file.options?.client ? { client: file.options.client } : {},
        host.bodyLimit,
        file.sourcePaths?.[row.id],
        host.spaces.find((space) => space.passageModel)?.passageModel,
        "kind" in facts && (facts.kind === "fetch" || (facts.kind === "put" && facts.resolvedBlob)),
        secrets,
      );
      return { doc: source, loaded, warnings, secrets };
    };
    if ("kind" in facts && facts.kind === "fetch") {
      const { url, sha256, ...rest } = sent as SourceReference & { url?: string; sha256?: string };
      const { bytes } = await resolveIngestSource(
        url === undefined ? { sha256: sha256! } : { url },
        this.o.blobs,
        { maxBytes: this.documentLimit },
      );
      return canonical({ ...rest, bytes: Buffer.from(bytes).toString("base64") } as PutDocument);
    }
    if ("kind" in facts && facts.kind === "sync") {
      const seed: SyncRequest = {
        documents: [await queuedDocument(host.store.dir, sent as SyncDocument)],
        origin: facts.origin,
        ...(file.options?.vectorsBy && { vectorsBy: file.options.vectorsBy }),
      };
      const clean = secrets?.sync(seed) ?? seed;
      return { ...host.loadSent(clean), seed: clean, secrets };
    }
    return canonical(sent as PutDocument);
  }

  /** Converts a waiting save, unless it is `prepared`, and compares it with what the index holds. */
  private async open(
    row: Waiting,
    files: ReadFiles,
    known: Known,
    prepared?: Prepared,
  ): Promise<Opened> {
    const { host } = this;
    prepared ??= await this.read(row, files);
    const { doc: sent, warnings = [] } = prepared;
    const facts = factsOf(row);
    const { patched } = facts as Patched;
    const doc = patched ? { ...sent, fields: { ...sent.fields, ...patched } } : sent;
    const options = row.file ? (await this.load(row, files)).options : undefined;
    const held = known.held.get(doc.path);
    checkOwner(doc.id, held, facts.origin);
    // A queued view can fail its second read after the initial listing was checked.
    const same =
      (held !== undefined && doc.keep === true) ||
      (!known.incomplete?.has(doc.path) &&
        !("incomplete" in facts) &&
        held?.version === doc.version &&
        !host.store.reindex?.wanted(this.collection).has(doc.path) &&
        held.meta.split(":", 1)[0] === documentMeta(doc, host.fields) &&
        !heardOtherwise(held.meta, host.transcriber && hearing(host.transcriber, host.language)));
    return { prepared, doc, options, unread: warnings.map((w) => ({ id: doc.id, ...w })), same };
  }

  /** The parts of a long source, which are embedded one after the other. */
  private spansOf(loaded: LoadedDocument) {
    const { transcriber, spaces } = this.host;
    return ingestSpans(
      { ...loaded, bytes: Buffer.from(loaded.sha256 ?? sha256Hex(loaded.bytes)) },
      {
        format: transcriber ? `1+${transcriber.id}@${transcriber.revision}` : "1",
        embedder: spaces.map(embedderKey).join(","),
      },
    );
  }

  /**
   * A waiting save whose content is text in one span, with what is to be embedded of it, or nothing
   * for another one. Of a `short` one only: a longer one is not converted. Says whether it is `long`.
   */
  private async textOf(row: Waiting, files: ReadFiles, known: Known, short: boolean) {
    const { spaces, fields } = this.host;
    const sent = row.file && (await this.load(row, files)).documents[row.id];
    if (!sent || !isText(sent)) return;
    const long = lettersOf(sent, SHORT) > SHORT;
    if (short && long) return;
    const opened = await this.open(row, files, known);
    const { doc, same } = opened;
    if (same) return { opened, pieces: [], long };
    checkDocument(doc, fields);
    const { loaded } = opened.prepared;
    if (loaded.views.some((view) => modalityOf(viewKind(view)) !== "text")) return;
    if (this.spansOf(loaded).length > 1) return;
    return { opened, pieces: await textPieces(spaces, doc, loaded.views, fields), long };
  }

  /**
   * Sends the texts of the first of these documents and of the short ones after it to the hosted
   * models together, and writes each answer to the vector cache before the next request. A first one
   * that is long goes alone. `ahead` then has the documents, to be made from their vectors. Those
   * that are not text, or that are cut into spans, are left out, and each is made on its own.
   * `room` is how many bytes the documents may take; the first one may take more, as it does when
   * it is made on its own.
   */
  private async askAhead(
    ledger: Ledger,
    [first, ...after]: Waiting[],
    files: ReadFiles,
    known: Known,
    ahead: Map<number, Ahead>,
    room: number,
    inputs?: (row: Waiting) => Piece[] | undefined,
  ): Promise<void> {
    const { store, spaces } = this.host;
    const asked = spaces.flatMap((space) => {
      const requests = space.jobs?.inputs.includes("text") ? undefined : textRequests(space);
      const texts = new Map<string, AskedText>();
      return requests ? [{ space, key: cacheKey(this.collection, space), requests, texts }] : [];
    });
    if (!asked.length || !first || this.halfway?.seq === first.seq) return;
    const stopped = () =>
      this.stopping.signal.aborted || this.resting || endSignal()?.aborted === true;

    let left = room;
    const tries = new Map<number, number>();
    for (const row of [first, ...after]) {
      const others = row !== first;
      if (stopped()) return;
      if (row.kind !== "put" || ahead.has(row.seq)) continue;
      // One that cannot be read fails with that in its own turn.
      const piecesIn = inputs?.(row);
      const size = piecesIn?.reduce((n, p) => n + p.text.length, 0) ?? 0;
      const text = inputs
        ? piecesIn && piecesIn.every((p) => p.modality === "text") && !(others && size > SHORT)
          ? { pieces: piecesIn, opened: undefined, long: size > SHORT }
          : undefined
        : await this.textOf(row, files, known, others).catch(() => undefined);
      if (!text) {
        if (others) continue;
        return;
      }
      const { opened, pieces, long } = text;
      const wanted = asked.map(({ space }) => wantedBy(space, spaces, pieces));
      const bytes = wanted.reduce(
        (sum, { size }, i) => sum + size * asked[i]!.space.dimension * 4,
        opened ? preparedBytes(opened.prepared) : size,
      );
      if (others && bytes > left) break;
      left -= bytes;
      tries.set(row.seq, row.tries);
      ahead.set(row.seq, { opened, vectors: new Map(), embedded: 0, bytes });
      for (const [i, { texts }] of asked.entries())
        for (const [name, { sha256, view, content }] of wanted[i]!) {
          const text = texts.get(name);
          if (text) text.seqs.push(row.seq);
          else texts.set(name, { sha256, view, content: content as string, seqs: [row.seq] });
        }
      if (long) break;
    }

    const give = (key: string, { seqs }: AskedText, vector: CachedVector) => {
      for (const seq of seqs) {
        const { vectors } = ahead.get(seq)!;
        const own = vectors.get(key) ?? new Map<string, CachedVector>();
        vectors.set(key, own.set(vecKey(vector.sha256, vector.view), vector));
      }
    };
    await Promise.all(
      asked.map(async ({ space, key, requests, texts }) => {
        if (!texts.size) return;
        for (const vector of await store.cachedVectors(key, [...texts.values()])) {
          const name = vecKey(vector.sha256, vector.view);
          give(key, texts.get(name)!, vector);
          texts.delete(name);
        }
        await askTogether(space, requests, [...texts.values()], {
          live: (seqs) =>
            new Set(
              [
                ...ledger.take(seqs.length, { only: seqs, holder: this.holder }),
                ...ledger.owed(seqs.length, { collection: this.collection, only: seqs, skip: [] }),
              ].map(({ seq }) => seq),
            ),
          stopped,
          general: (error) => busyFor(error) !== undefined || lacking(error),
          last: (seqs) => seqs.some((seq) => tries.get(seq)! + 1 >= TRIES),
          failed: (seqs, error) => {
            const at = Date.now();
            for (const seq of seqs) ahead.get(seq)!.failed ??= { error, at };
          },
          keep: async (some, made) => {
            const resets = ledger.resets();
            const answered: Uncached[] = [];
            for (const [i, text] of some.entries()) {
              const { sha256, view, seqs } = text;
              const vector: CachedVector = { sha256, view, vec: made[i]! };
              give(key, text, vector);
              ahead.get(seqs[0]!)!.embedded++;
              const vectors = new Map([[key, new Map([[vecKey(sha256, view), vector]])]]);
              // One that is removed or replaced meanwhile keeps only its own vectors out.
              for (const seq of seqs) answered.push({ seq, resets, vectors });
            }
            await this.keep(answered);
          },
        });
      }),
    );
  }

  /**
   * Converts and embeds one waiting document in memory. A removal and a patch have nothing to make.
   * Answers nothing for a job's long document that the next step goes on with. `ahead` is what the
   * step already asked for.
   */
  private async make(
    row: Waiting,
    files: ReadFiles,
    known: Known,
    job: boolean,
    ahead?: Ahead,
    deferred?: Piece[],
  ): Promise<Made | "unchanged" | undefined> {
    const none: Made = { counts: {}, unread: [] };
    if (row.kind !== "put") return none;
    const before = this.kept.get(row.seq);
    if (before) return before;
    const { host } = this;
    const { fields } = host;
    // What every document of the step asks of the index is read once.
    const base = new Proxy(host.store, {
      get(target, key) {
        if (key === "embedders") return async () => known.embedders;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const tree = this.collection;
    const facts = factsOf(row);
    const resets = (await this.ledger()).resets();
    const halfway = job ? this.halfway : undefined;
    if (job) this.halfway = undefined;
    const begun = halfway?.seq === row.seq && halfway.resets === resets ? halfway : undefined;
    const { prepared, doc, options, unread, same } =
      ahead?.opened ?? (await this.open(row, files, known, begun?.prepared));
    const { loaded, seed } = prepared;
    const { patchedBy } = facts as Patched;
    if (same) {
      const recoveredSecrets = prepared.secrets?.removed;
      return unread.length || recoveredSecrets
        ? { ...none, unread, recoveredSecrets }
        : "unchanged";
    }

    const { store, staged } = stagedStore(base, (write) => locked(host.store, write));
    /** The vectors that went to the vector cache already. */
    const cached = new Set<Float32Array>();
    /** Writes what a hosted model answered at once: the rest of the document may fail. */
    const kept: RefreshOptions["kept"] = async (embedder, made) => {
      const own = new Map(made.map((vector) => [vecKey(vector.sha256, vector.view), vector]));
      await this.keep([{ seq: row.seq, resets, vectors: new Map([[embedder, own]]) }]);
      for (const { vec } of made) cached.add(vec);
    };
    for (const given of [this.canaries, ahead?.vectors ?? []])
      for (const [embedder, vectors] of given) {
        for (const { vec } of vectors.values()) cached.add(vec);
        await store.cacheVectors(embedder, [...vectors.values()]);
      }
    if (seed) {
      await host.cacheSent(seed, store);
      await host.checkSent({ ...seed, transcriber: options?.transcriber }, [doc], store);
    }
    const counts: Counts = begun?.counts ?? (ahead ? { embeddedTexts: ahead.embedded } : {});
    const refresh = async (into: Store, content: LoadedDocument, whole: boolean) => {
      const secrets = prepared.secrets ?? (host.removeSecrets ? new SecretRemoval() : undefined);
      const stats: RefreshStats = await refreshTree({
        store: into,
        secrets,
        embedders: host.spaces,
        ...(deferred && { deferVectors: deferred }),
        ...(whole &&
          host.transcriber && {
            transcriber: host.transcriber,
            transcriberNamed: options?.transcriber === host.transcriber.id,
            ...(host.language !== undefined && { language: host.language }),
          }),
        source: { origin: facts.origin, list: async () => [doc], load: async () => content },
        fields,
        tree,
        changes: { stale: [doc], previous: new Map() },
        partial: true,
        span: !whole,
        ...(job && { kept }),
        ...(whole && {
          partly: (document, warning) => {
            if ((job || deferred) && warning === "speech_may_be_missing") {
              unread.push({
                ...document,
                reason: document.message === speechMessages.whisper_vnni ? "whisper_vnni" : warning,
              });
            } else unread.push(document);
          },
        }),
      });
      if (secrets?.removed) counts.secretsRemoved = secrets.removed;
      for (const name of COUNTED) counts[name] = (counts[name] ?? 0) + stats[name];
    };
    // A long source is embedded span by span. The vectors of those that ended go to the vector
    // cache in groups too, so a step that is cut off repeats about one group at most.
    const spans = deferred ? [] : this.spansOf(loaded);
    let began = this.now();
    /** Hands what was made since the last call to the vector cache's next write. */
    const done = async (vectors: StagedWrites["vectors"]) => {
      const ms = this.now() - began;
      const fresh = new Map(
        [...vectors].map(([key, all]) => [
          key,
          new Map([...all].filter(([, vector]) => !cached.has(vector.vec))),
        ]),
      );
      const bought = !ahead || this.host.spaces.some((space) => paidIn(space, tree, fresh));
      if (job) await this.cache(row.seq, fresh, ms, bought);
      began = this.now();
    };
    if (spans.length > 1)
      for (const [i, { views }] of spans.entries()) {
        if (i < (begun?.spans ?? 0)) continue;
        // It writes to the document's staged store, which takes the lock itself.
        const span = stagedStore(store, (write) => write());
        await refresh(span.store, { ...loaded, views }, false);
        await done(span.staged.vectors);
        for (const [embedder, vectors] of span.staged.vectors)
          await store.cacheVectors(embedder, [...vectors.values()]);
        // Also after the last span: the document's own text is embedded once these are written.
        if (job && this.group.last) {
          this.halfway = { seq: row.seq, resets, prepared, counts, spans: i + 1 };
          return undefined;
        }
      }
    await refresh(store, loaded, true);
    if (deferred && loaded.views.some((v) => viewKind(v) === "image")) {
      for (const part of staged.rows)
        if (part.viewKind === "image")
          part.searchText = [doc.id, part.searchText ?? part.text].filter(Boolean).join("\n");
    }
    const whole = deferred ? false : await this.forNext(store, loaded, job ? kept : undefined);
    // The canary is embedded once, not once for each document of a step.
    for (const [embedder, cached] of staged.vectors)
      for (const [key, vector] of cached)
        if (vector.view === CANARY_VIEW) this.canaries.set(embedder, new Map([[key, vector]]));
    // A job's finished vectors are kept before the commit: a program that is killed leaves them
    // to the one that makes the document again.
    await done(staged.vectors);
    return {
      ...(deferred && { deferred }),
      output: { source: staged.source!, rows: staged.rows, vectors: staged.vectors },
      counts,
      unread,
      whole,
      ...(patchedBy !== undefined && { patchedBy }),
    };
  }

  /**
   * While a reindex goes on, embeds the document's media with the next embedders as well: the
   * index does not keep it. The save stands also when they fail. Answers whether they have it.
   */
  private async forNext(
    store: Store,
    media: LoadedDocument | Piece[],
    kept: RefreshOptions["kept"],
  ): Promise<boolean> {
    const { reindex } = this.host.store;
    const embedders = reindex?.forSaves();
    if (!embedders) return !reindex?.building;
    const late = new AbortController();
    try {
      await Promise.race([
        cacheMedia({ store, tree: this.collection, embedders, ...(kept && { kept }) }, media),
        sleep(NEXT_MS, undefined, { signal: late.signal }).then(() => {
          throw new Error("The next embedders did not answer.");
        }),
      ]);
      return true;
    } catch (error) {
      if (this.stopping.signal.aborted || endSignal()?.aborted) throw error;
      reindex!.failedSave();
      return false;
    } finally {
      late.abort();
    }
  }

  /**
   * Keeps the vectors that `ms` of work made of the waiting save `seq` for the folder's vector
   * cache. Those that wait are written before the work on one more, as long as the step's longest,
   * could pass the limit. The second time that is so in a step, the step ends instead, and writes
   * them before its commit. What was `bought` from a hosted model is written at once.
   */
  private async cache(seq: number, vectors: StagedWrites["vectors"], ms: number, bought: boolean) {
    if (![...vectors.values()].some((cached) => cached.size)) return;
    this.uncached.push({ seq, resets: (await this.ledger()).resets(), vectors });
    this.uncachedMs += ms;
    // What a hosted model made was paid for, however short the work.
    if (this.host.hosted && bought) return this.cacheMade();
    this.group.longestMs = Math.max(this.group.longestMs, ms);
    // The next one can take as long, and a kill in it would lose it with those that wait.
    if (this.uncachedMs + this.group.longestMs <= CACHE_WORK_MS) return;
    // Its texts went out for a whole step, which goes on for them.
    if (this.host.hosted) return this.cacheMade();
    if (this.group.written) this.group.last = true;
    else {
      this.group.written = true;
      await this.cacheMade();
    }
  }

  /** Writes what one request to a hosted model was answered, in a write of its own. */
  private keep(answered: Uncached[]): Promise<void> {
    return this.keeping(() => {
      this.uncached.push(...answered);
      return this.cacheMade();
    });
  }

  /**
   * Writes the vectors that wait to the folder's vector cache in one write, in a short hold of
   * the step lock. Not those of a save that no longer waits: a removal that took it away has then
   * said what is to be erased, and vectors written after that would stay. Nor what was made
   * before a reset.
   */
  private async cacheMade() {
    if (!this.uncached.length) return;
    const held = await this.host.store.hold();
    try {
      const made = this.uncached;
      this.uncached = [];
      this.uncachedMs = 0;
      const ledger = await this.ledger();
      const states = ledger.states(made.map(({ seq }) => seq));
      const resets = ledger.resets();
      const all = new Map<string, Map<string, CachedVector>>();
      for (const { seq, resets: then, vectors } of made) {
        if ((states.get(seq) !== "waiting" && states.get(seq) !== "wordsOnly") || then !== resets)
          continue;
        for (const [embedder, cached] of vectors) {
          const together = all.get(embedder) ?? new Map<string, CachedVector>();
          all.set(embedder, together);
          for (const [key, vector] of cached) together.set(key, vector);
        }
      }
      const vectors = new Map(
        [...all].map(([embedder, together]) => [embedder, [...together.values()]]),
      );
      if ([...vectors.values()].some(({ length }) => length))
        await staged("cache", () => this.host.store.cacheTogether(vectors));
    } finally {
      await held.release();
    }
  }

  /**
   * The step's one commit, and then its record in the ledger. The stored number of each document
   * and the ledger's states are read just before: a write that is not newer than what the index
   * holds, or was replaced or cancelled meanwhile, changes nothing.
   *
   * A patch or a removal changes the document the index holds now, whatever waits. A patch is
   * also added to the waiting save of its document, in the ledger write that marks it done, so
   * the save is made with it. Such a patch keeps the document's number: the save or removal that
   * waits is still the newer write.
   *
   * `read` is what was read of these documents in this hold of the lock, with no write since.
   */
  private async commit(
    ledger: Ledger,
    rows: Waiting[],
    made: Map<number, Made | "unchanged">,
    read?: Read,
  ) {
    if (!rows.length) return;
    const { store, spaces } = this.host;
    // The work stays in the ledger, for the index with the other embedders.
    if (store.retired) throw retired();
    const tree = this.collection;
    const ids = rows.map(({ id }) => id);
    const found = [...(read?.held ?? (await store.heldDocuments(tree, ids)))];
    const stored = new Map(found.map(([id, { seq }]) => [id, seq]));
    const held = new Map(found.map(([id, { source }]) => [id, source]));
    const states = ledger.states(rows.map(({ seq }) => seq));
    const live = rows.filter(
      (row) => states.get(row.seq) === "waiting" && (stored.get(row.id) ?? 0) < row.seq,
    );
    const failures = new Map<number, unknown>();
    const applied = new Set<number>();
    const paths: string[] = [];
    const gone: string[] = [];
    /** A source's document is saved or removed, so the collection is no longer what it was built from. */
    let sourceSeq = 0;
    const outputs: NonNullable<Made["output"]>[] = [];
    const patched = new Map<string, Record<string, FieldValue>>();
    /** The waiting saves that patches of this commit are added to. */
    const amended: [number, Record<string, FieldValue>, number][] = [];
    const overs = live.flatMap((row) => {
      const { over } = factsOf(row) as Pick<Chosen, "over">;
      return over === undefined ? [] : [over];
    });
    const saves = ledger.states(overs);
    const passing = ledger.passing(
      live.filter(({ kind }) => kind === "patch").map(({ seq }) => seq),
    );
    for (const row of live) {
      try {
        // A patch changes fields of a document whoever added it, and so does a removal of all.
        const facts = factsOf(row);
        if (row.kind !== "patch" && !("whoever" in facts))
          checkOwner(row.id, held.get(row.id), facts.origin);
      } catch (error) {
        failures.set(row.seq, error);
        continue;
      }
      const result = made.get(row.seq);
      const facts = factsOf(row);
      const others = facts.origin !== PUSH_ORIGIN || "whoever" in facts;
      if (row.kind === "put") applied.add(row.seq);
      else {
        // The save that waited when the document was chosen. No commit was halfway then, and none
        // writes that save before this row: so the index holds what it held when this was chosen.
        const { over, part } = factsOf(row) as Pick<Chosen, "over" | "part">;
        const save = over === undefined ? undefined : saves.get(over);
        if (part !== "waiting" && held.has(row.id)) {
          applied.add(row.seq);
          if (row.kind === "remove") {
            gone.push(row.id);
            if (others) sourceSeq = Math.max(sourceSeq, row.seq);
          } else if (row.fields) patched.set(row.id, { ...patched.get(row.id), ...row.fields });
        }
        if (row.kind === "patch" && row.fields && save === "waiting" && part !== "held")
          amended.push([over!, row.fields, row.seq]);
      }
      if (row.kind !== "put") continue;
      if (result && result !== "unchanged" && result.output) {
        // The fields that patches set while the document was made are laid over it. Its mark
        // then says that a later save compares the fields again.
        const { patched, patchedBy } = factsOf(row) as Patched;
        const { source, rows: madeRows, vectors } = result.output;
        outputs.push(
          patched && patchedBy !== result.patchedBy
            ? {
                source: { ...source, meta: markOf(source.meta) },
                rows: madeRows.map((made) => ({ ...made, fields: { ...made.fields, ...patched } })),
                vectors,
              }
            : result.output,
        );
        paths.push(row.id);
        if (others) sourceSeq = Math.max(sourceSeq, row.seq);
      }
    }
    // Record before the disk commit so a restart cannot let an older job claim this write.
    if (sourceSeq) ledger.sourceWrite(tree, sourceSeq);
    const owed = ledger.owedFor(tree, [...patched.keys()]);
    const finishing = this.finishing(ledger, rows, failures);
    if (paths.length || gone.length || patched.size || finishing.length)
      await store.stamped(
        new Map(
          live.map((row) => [
            row.id,
            passing.has(row.seq) || (row.kind === "patch" && owed.has(row.id))
              ? (stored.get(row.id) ?? 0)
              : saveStamp(row),
          ]),
        ),
        () =>
          store.batch(async () => {
            if (patched.size)
              await staged("patch", () =>
                patchIndexed(
                  store,
                  tree,
                  [...patched.keys()].map((id) => held.get(id)!),
                  (path) => patched.get(path)!,
                  this.host.fields,
                ),
              );
            if (paths.length || gone.length) {
              // A document that was put or taken back says nothing of the source.
              if (sourceSeq) await store.clearBuiltFrom(tree);
              // Documents that hold the same picture or passage share its vector.
              const vectors = new Map<string, Map<string, CachedVector>>();
              for (const output of outputs)
                for (const [embedder, cached] of output.vectors) {
                  const all = vectors.get(embedder) ?? new Map<string, CachedVector>();
                  vectors.set(embedder, all);
                  for (const [key, vector] of cached) all.set(key, vector);
                }
              for (const [embedder, all] of vectors)
                if (all.size) await store.cacheWithSave(embedder, [...all.values()]);
              await store.replacePaths(
                tree,
                [...paths, ...gone],
                outputs.flatMap(({ rows }) => rows),
              );
              if (gone.length) await store.removeSources(tree, gone);
            }
            if (outputs.length) {
              await store.putSources(outputs.map(({ source }) => source));
              const recorded = read?.embedders ?? (await store.embedders());
              const current = spaces.map(embedderRecord);
              const records = recorded.length ? widenedRecords(recorded, current) : current;
              if (records) await store.recordEmbedders(records);
            }
            for (const { head } of finishing) await recordBuild(store, tree, head);
          }),
      );
    // The commit is on the disk. Now the ledger says so, and what each job counts.
    const dropped: string[] = [];
    const waited = live.filter(
      (row) =>
        row.kind === "remove" &&
        !gone.includes(row.id) &&
        // One that was only for the indexed document took no save away.
        (factsOf(row) as Pick<Chosen, "part">).part !== "held",
    );
    ledger.write(() => {
      for (const amend of amended) ledger.amend(...amend);
      if (failures.size) this.leftBehind(ledger);
      for (const [seq, error] of failures)
        dropped.push(...ledger.fail(seq, failureFor(error)).files);
      const deferred = new Map<number, { file: string; parts: string[] }>();
      const pending = new Map<number, number>();
      for (const { seq } of live) {
        const result = made.get(seq);
        if (!result || result === "unchanged" || !result.deferred || failures.has(seq)) continue;
        pending.set(seq, result.vectorBytes!);
        if (result.media) deferred.set(seq, result.media);
      }
      if (pending.size) dropped.push(...ledger.wordsOnly([...pending.keys()], deferred, pending));
      dropped.push(
        ...ledger.done(rows.flatMap(({ seq }) => (pending.has(seq) ? [] : [seq]))).files,
      );
      // A save that an earlier commit wrote and did not note may have made its document.
      ledger.made(
        rows.flatMap(({ seq, kind, id }) =>
          kind === "put" &&
          states.get(seq) === "waiting" &&
          (applied.has(seq) ? !held.has(id) : (stored.get(id) ?? 0) >= seq)
            ? [seq]
            : [],
        ),
      );
      // Only of what this commit made: another program's commit has noted its own.
      ledger.missed(
        live.flatMap(({ seq, kind }) =>
          kind !== "put" && !applied.has(seq) && !failures.has(seq) ? [seq] : [],
        ),
      );
      // The disk write may have survived a crash before ledger.done. Only an
      // exact stamp belongs to this waiting save, never a later replacement.
      const recovered = rows.filter(
        (row) =>
          row.kind === "put" &&
          states.get(row.seq) === "waiting" &&
          stored.get(row.id) === saveStamp(row),
      );
      for (const [job, own] of Map.groupBy([...live, ...recovered], (row) => row.job)) {
        const details = (ledger.job(job)?.details ?? {}) as Details;
        const counts: Counts = { ...details.counts };
        const unread = [...(details.unread ?? [])];
        for (const row of own) {
          if (failures.has(row.seq)) continue;
          if (row.kind === "remove" && gone.includes(row.id))
            counts.removed = (counts.removed ?? 0) + 1;
          const result = made.get(row.seq);
          const recoveredWrite = stored.get(row.id) === saveStamp(row);
          const madeRow = result === "unchanged" ? undefined : result;
          if (recoveredWrite || madeRow?.output) {
            let removed = factsOf(row).secretsRemoved ?? 0;
            if (recoveredWrite)
              removed += madeRow?.recoveredSecrets ?? madeRow?.counts.secretsRemoved ?? 0;
            if (removed) counts.secretsRemoved = (counts.secretsRemoved ?? 0) + removed;
          }
          if (recoveredWrite || !madeRow) continue;
          for (const [name, n] of Object.entries(madeRow.counts))
            counts[name as keyof Counts] = (counts[name as keyof Counts] ?? 0) + n;
          unread.push(
            ...madeRow.unread.map(({ id, code, reason }) => ({
              id,
              code,
              ...(reason && { reason }),
            })),
          );
        }
        ledger.describe(job, {
          ...details,
          counts,
          ...(unread.length > 0 && { unread }),
        } satisfies Details);
      }
      // A removal of a document that only waited: the ledger and the queue still hold what was
      // sent of it, until the upkeep erases it.
      if (waited.length) {
        const id = randomUUID();
        ledger.erasure(id, {
          id,
          at: Date.now(),
          rewrittenAt: 0,
          exactFragments: true,
          fragments: {},
          vectors: [],
          media: [],
          // The spans of a long one that were embedded while it waited are in the vector cache.
          unused: true,
          unusedIn: [tree],
          ids: { [tree]: waited.map((row) => row.id) },
        } satisfies Removal);
      }
      ledger.forget(Date.now() - KEPT_MS);
    });
    await this.drop(dropped);
    store.reindex?.sent(
      tree,
      live.flatMap(({ seq, id }) => {
        const result = made.get(seq);
        return applied.has(seq) && result !== "unchanged" && result?.whole ? [id] : [];
      }),
    );
    // The answer does not wait for the folder's copy in a bucket. A removal's does, in `change`.
    store.copy?.soon();
    if (waited.length) store.tendLater();
    // A job's documents are counted here, and how long each waited. A caller's own are its request's.
    const op = operation();
    const created = new Map<string, number>();
    for (const row of live) {
      if (!op || this.waited.has(row.seq) || failures.has(row.seq)) continue;
      if (!created.has(row.job)) created.set(row.job, ledger.job(row.job)?.created ?? Date.now());
      op.add("documents", 1);
      op.commitLag.push(Math.max(0, Date.now() - created.get(row.job)!) / 1000);
    }
    for (const row of rows) {
      this.pauses.delete(row.seq);
      this.kept.delete(row.seq);
      if (!this.waited.has(row.seq)) continue;
      // Another program's commit made it, and noted in the ledger whether it changed anything.
      if (row.kind !== "put" && states.get(row.seq) === "done") continue;
      const error = failures.get(row.seq);
      // A save whose rows a commit wrote before it failed is written, by this very row.
      const written = row.kind === "put" && stored.get(row.id) === saveStamp(row);
      const result = applied.has(row.seq) || written ? made.get(row.seq) : undefined;
      this.results.set(row.seq, error ? { error } : (result ?? "unchanged"));
    }
  }

  /**
   * The jobs this commit ends that list a whole origin: the collection is then built from their
   * listing. Not when a document of the job failed or was replaced, or an earlier one still waits.
   */
  private finishing(ledger: Ledger, rows: Waiting[], failures: Map<number, unknown>) {
    const ending: { origin: string; head: string }[] = [];
    const taken = new Set(rows.map(({ seq }) => seq));
    for (const [job, own] of Map.groupBy(rows, (row) => row.job)) {
      const counts = ledger.job(job);
      const finish = (counts?.details as Details | undefined)?.finish;
      if (!counts || !finish || counts.failed || counts.replaced || counts.cancelled) continue;
      if (own.some(({ seq }) => failures.has(seq))) continue;
      if (ledger.overtaken(this.collection, job)) continue;
      // A resend may have supplied only the documents that earlier jobs did not cover.
      if (finish.requires) {
        const states = ledger.states(finish.requires);
        const committed = (seq: number) =>
          states.get(seq) === "done" ||
          (states.get(seq) === "waiting" && taken.has(seq) && !failures.has(seq));
        if (!finish.requires.every(committed)) continue;
      }
      const first = Math.min(...own.map(({ seq }) => seq));
      const left = ledger.waiting(this.collection).filter(({ seq }) => !taken.has(seq));
      if (left.some((row) => row.job === job || row.seq < first)) continue;
      ending.push(finish);
    }
    return ending;
  }
}

/**
 * The sources as they stand once every waiting document is committed, so a resend is compared with
 * its last state. The `wanted` ones, whose media a reindex lacks, stand as if they had changed.
 */
function pendingView(store: Store, waiting: Waiting[], wanted?: Set<string>): Store {
  const last = new Map(waiting.filter(({ kind }) => kind !== "patch").map((row) => [row.id, row]));
  const overlay = (tree: string, rows: SourceRow[], paths: Iterable<string>) => {
    const held = new Map(
      rows.map((row) => [row.path, wanted?.has(row.path) ? { ...row, version: "" } : row]),
    );
    for (const path of paths) {
      const row = last.get(path);
      if (!row) continue;
      const facts = factsOf(row);
      if (row.kind === "remove") held.delete(path);
      else {
        const { version, meta } =
          "kind" in facts && facts.kind === "sync" ? facts : { version: "", meta: "" };
        held.set(path, { tree, path, origin: facts.origin, version, meta, sha256: "" });
      }
    }
    return [...held.values()];
  };
  return {
    sources: store.sources.bind(store),
    sourcesByPaths: async (tree: string, paths: string[]) =>
      overlay(tree, await store.sourcesByPaths!(tree, paths), paths),
    async *sourcePaths(tree: string, origin: string) {
      for await (const page of store.sourcePaths!(tree, origin))
        yield page.filter((path) => !last.has(path));
      yield [...last.values()]
        .filter((row) => row.kind !== "remove" && factsOf(row).origin === origin)
        .map((row) => row.id);
    },
  } as unknown as Store;
}
