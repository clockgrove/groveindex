/**
 * Durable ingest jobs over one index. The ledger is the queue; this adds what an item means for an
 * index: how a document is submitted, embedded away from the writer, and folded into the tables.
 */
import type { BlobSource } from "./blob-source.ts";
import { settled } from "./portable.ts";
import type { PutDocument, PutOptions } from "./contract/documents.ts";
import type { IngestJobStatus, IngestRequest, SourceReference } from "./contract/jobs.ts";
import type { Price, SyncDocument, SyncRequest, SyncResult } from "./contract/sync.ts";
import { CANARY_VIEW } from "./canary.ts";
import { patchIndexed } from "./edits.ts";
import { type Embedder, embedderKey } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  checkOwner,
  type Changes,
  embedderRecord,
  missingPaths,
  refreshTree,
  widenedRecords,
} from "./indexer.ts";
import type { IngestFiles } from "./ingest-files.ts";
import { inputName } from "./ingest-sweep.ts";
import {
  type Exclusive,
  type IngestItem,
  IngestLedger,
  type QueuedFields,
} from "./ingest-ledger.ts";
import { type IngestObjects, resultLimit } from "./ingest-objects.ts";
import {
  type Counts,
  type IngestFailures,
  type IngestProcessor,
  IngestQueue,
} from "./ingest-queue.ts";
import { resolveIngestSource } from "./ingest-source.ts";
import { ingestSpans } from "./ingest-spans.ts";
import type { LanceStore } from "./lance-store.ts";
import { canonicalizePut, readPut } from "./push.ts";
import {
  documentMeta,
  type LoadedDocument,
  PUSH_ORIGIN,
  type ReadProblem,
  sha256Hex,
  type SourceDocument,
  type UnreadDocument,
  withoutReads,
} from "./source.ts";
import { type StagedWrites, stagedStore } from "./staged-store.ts";
import { several } from "./several.ts";
import type {
  CachedVector,
  FieldValue,
  Fields,
  FilterTerm,
  Row,
  SourceRow,
  Store,
} from "./store.ts";
import { failureOf, operate, Operation, operation } from "./telemetry.ts";
import { heardOtherwise, hearing, markOf, type Transcriber } from "./transcriber.ts";

/** Bumped when a staged result's layout or the conversion of a document changes. */
const FORMAT = "2";
const RETRY_MS = 60_000;
const COUNTED = [
  "embeddedImages",
  "embeddedTexts",
  "embeddedAudio",
  "embeddedVideo",
  "transcribedS",
] as const;

/** When a job is next looked at, and how often in a row that has failed. */
type Turn = { at: number; failures: number };
const later = ({ failures }: Turn): Turn => ({
  at: Date.now() + Math.min(RETRY_MS, 1000 * 2 ** failures),
  failures: failures + 1,
});

type Named = { transcriber?: string };
type Work =
  | ({ kind: "sync"; payload: string; version: string; meta: string } & Pick<
      SyncRequest,
      "vectorsBy"
    > &
      Named &
      QueuedFields)
  | ({ kind: "put"; payload: string; sourcePath?: string } & PutOptions & QueuedFields)
  | ({ kind: "fetch"; document: SourceReference } & PutOptions & QueuedFields)
  | { kind: "remove"; origin: string };

/** What a job does last: record what the collection was built from, when a sync completes it. */
interface Finish {
  origin?: string;
  head?: string;
}

type Prepared = {
  doc: SourceDocument;
  loaded: LoadedDocument;
  seed?: SyncRequest;
  warnings?: ReadProblem[];
};

/** The parts of an index the jobs work with. */
export interface JobHost {
  store: LanceStore;
  collection: string;
  spaces: Embedder[];
  fields: Fields;
  transcriber?: Transcriber;
  language?: string;
  bodyLimit: number;
  /** Runs `work` as the index's writer, after recovering an interrupted batch. */
  writing<T>(work: () => Promise<T>): Promise<T>;
  assertSameEmbedder(): Promise<void>;
  startOver(origin: string): Promise<void>;
  /** After each commit of a job, and once it is `done`: merges small files and extends the indexes. */
  upkeep(done: boolean): Promise<void>;
  originOf(request: SyncRequest): string;
  checkSync(request: SyncRequest): void;
  /** Splits a listing into what the index already has, what it needs and what was sent. */
  listing(request: SyncRequest, view: Store): Promise<{ changes: Changes; needed: string[] }>;
  checkSent(request: SyncRequest, stale: SourceDocument[], store: Store): Promise<void>;
  loadSent(request: SyncRequest): { doc: SourceDocument; loaded: LoadedDocument };
  cacheSent(request: SyncRequest, store: Store): Promise<void>;
  /** Refuses a put whose audio would run a gated transcriber the caller did not name. */
  checkPut(mediaType: string | undefined, options: Named): void;
  hosted: boolean;
  price(doc: SourceDocument, loaded: LoadedDocument): Promise<Price>;
}

export interface JobOptions {
  /** Where a document given by content hash is read from. */
  blobs?: BlobSource;
  /** The queue's objects, when the store is a bucket. */
  objects?: IngestObjects;
  files: IngestFiles;
  exclusive?: Exclusive;
  /** How long a claim lasts without being extended, in milliseconds; 60,000 when absent. */
  claimMs?: number;
  /** Told what each step of a job used, once it ends. */
  onStep?: (job: string, op: Operation) => void;
}

const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new GroveIndexError("invalid_input", message, { details });

const shown = ({ code, message, hint }: GroveIndexError) => ({
  code,
  message,
  ...(hint !== undefined && { hint }),
});

const pack = (vec: Float32Array) =>
  Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64");
const unpack = (text: string) =>
  new Float32Array(Uint8Array.from(Buffer.from(text, "base64")).buffer);

type PackedVectors = [embedder: string, vectors: [sha256: string, view: string, vec: string][]][];

const packVectors = (vectors: StagedWrites["vectors"]): PackedVectors =>
  [...vectors].map(([embedder, held]) => [
    embedder,
    [...held.values()].map((v) => [v.sha256, v.view, pack(v.vec)]),
  ]);

const unpackVectors = (packed: PackedVectors): [string, CachedVector[]][] =>
  packed.map(([embedder, held]) => [
    embedder,
    held.map(([sha256, view, vec]) => ({ sha256, view, vec: unpack(vec) })),
  ]);

type Output = {
  /** The kept spans this output replaces. */
  spans: string[];
  source: SourceRow;
  rows: (Omit<Row, "vectors"> & { vectors: Record<string, string> })[];
  vectors: PackedVectors;
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const decode = <T>(bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString()) as T;

const spanName = (collection: string, key: string, versions: object) =>
  `spans/${sha256Hex(JSON.stringify([collection, key, versions]))}`;

/** The sources as they stand once every open item commits, so a resend is compared with its last state. */
function pendingView(store: Store, open: IngestItem[]): Store {
  const last = new Map(open.map((item) => [item.id, item]));
  const overlay = (tree: string, rows: SourceRow[], paths: Iterable<string>) => {
    const held = new Map(rows.map((row) => [row.path, row]));
    for (const path of paths) {
      const item = last.get(path);
      if (!item) continue;
      const work = item.details as Work;
      if (work.kind === "remove") held.delete(path);
      else {
        const { version, meta } =
          work.kind === "sync" && !work.patch ? work : { version: "", meta: "" };
        held.set(path, { tree, path, origin: work.origin, version, meta, sha256: "" });
      }
    }
    return [...held.values()];
  };
  return {
    ...bound(store),
    sourcesByPaths: async (tree, paths) =>
      overlay(tree, await store.sourcesByPaths!(tree, paths), paths),
    async *sourcePaths(tree, origin) {
      for await (const page of store.sourcePaths!(tree, origin))
        yield page.filter((path) => !last.has(path));
      const added = [...last.values()].filter(({ details }) => {
        const work = details as Work;
        return work.kind !== "remove" && work.origin === origin;
      });
      yield added.map((item) => item.id);
    },
  };
}

/** Only the reads a listing makes. */
const bound = (store: Store) => ({ sources: store.sources.bind(store) }) as unknown as Store;

export class IngestJobs {
  private readonly host: JobHost;
  private readonly o: JobOptions;
  private readonly ledger: IngestLedger;
  private readonly queue: IngestQueue;
  private readonly versions: { format: string; embedder: string };
  private readonly processor: IngestProcessor;
  private readonly stopping = new AbortController();
  private readonly waiting = new Map<string, Turn>();
  private readonly blocked = new Map<string, IngestJobStatus["blocked"]>();
  /** Jobs with nothing left to do until a later write of the same documents has ended. */
  private readonly held = new Set<string>();
  private stirred = 0;
  private readonly canaries: StagedWrites["vectors"] = new Map();
  private readonly spent = new Set<string>();
  private wakeup = Promise.withResolvers<void>();
  private running?: Promise<void>;
  private recovery?: Turn;
  private started = false;

  constructor(host: JobHost, o: JobOptions) {
    this.host = host;
    this.o = o;
    this.ledger = new IngestLedger(host.store, o.exclusive);
    this.queue = new IngestQueue(host.store, {
      ...(o.objects && { objects: o.objects }),
      ...(o.exclusive && { exclusive: o.exclusive }),
      ...(o.claimMs !== undefined && { ttlMs: o.claimMs }),
      beatMs: Math.max(1, (o.claimMs ?? 60_000) / 3),
      signal: this.stopping.signal,
    });
    const { transcriber } = host;
    this.versions = {
      format: transcriber ? `${FORMAT}+${transcriber.id}@${transcriber.revision}` : FORMAT,
      embedder: host.spaces.map(embedderKey).join(","),
    };
    this.processor = {
      versions: this.versions,
      check: () => host.assertSameEmbedder(),
      price: (items) => this.price(items),
      process: (item) => this.process(item),
      publish: (results) => this.publish(results),
      finish: (finish, items) => this.finish(finish as Finish, items),
    };
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const writing = () => this.host.writing(work);
    return this.o.exclusive ? this.o.exclusive(writing) : writing();
  }

  /** Continues every job of this collection an earlier process left unfinished. */
  start() {
    if (this.started) return;
    this.started = true;
    this.recovery = { at: 0, failures: 0 };
    this.drive();
  }

  private async recover() {
    if (await this.queue.idle()) return;
    for (const job of await this.queue.recover(this.host.collection))
      if (!this.waiting.has(job)) this.waiting.set(job, { at: 0, failures: 0 });
  }

  async status(job: string): Promise<IngestJobStatus> {
    const {
      nextAt: _nextAt,
      waits: _waits,
      price,
      counts,
      unread,
      ...status
    } = await this.queue.status(job);
    const blocked = status.outcome === "running" ? this.blocked.get(job) : undefined;
    return {
      ...status,
      ...(price !== undefined && { price }),
      ...(unread.length > 0 && { unread }),
      ...(Object.fromEntries(COUNTED.map((name) => [name, counts[name] ?? 0])) as Pick<
        IngestJobStatus,
        (typeof COUNTED)[number]
      >),
      errors: status.errors.map(({ id, error }) => ({ id, error: error! })),
      ...(blocked && { blocked }),
    };
  }

  get files(): IngestFiles {
    return this.o.files;
  }

  /** The state of the store's whole queue, for every collection. */
  backlog() {
    return this.host.store.ingestBacklog();
  }

  /** As `status`, or undefined when there is no such job. */
  async known(job: string): Promise<IngestJobStatus | undefined> {
    return (await this.ledger.head(job)) ? this.status(job) : undefined;
  }

  async control(job: string, action: "pause" | "resume" | "cancel"): Promise<IngestJobStatus> {
    await this.queue.control(job, action);
    if (action === "cancel") {
      this.stir();
      await this.exclusive(async () => this.dropPayloads((await this.ledger.read(job)).map(input)));
    }
    const status = await this.status(job);
    if (status.outcome === "running") this.wake(job);
    return status;
  }

  /** Resolves once the job is no longer running: it ended, or was paused. */
  wait(job: string, options: { signal?: AbortSignal } = {}): Promise<IngestJobStatus> {
    return settled(() => this.status(job), options);
  }

  /** Ends after the document in progress; the rest stay queued for the next start. */
  async stop(): Promise<void> {
    this.stopping.abort();
    this.wakeup.resolve();
    await this.running;
    this.o.objects?.destroy();
  }

  async submit(request: IngestRequest): Promise<IngestJobStatus> {
    const { client, transcriber, runId, within } = request;
    const options: PutOptions = { ...(client && { client }), ...(transcriber && { transcriber }) };
    const seen = new Set<string>();
    const payloads = new Map<string, Uint8Array>();
    const works: { id: string; work: Work }[] = [];
    for (const doc of [request.documents].flat()) {
      if (seen.has(doc?.id))
        throw invalid(`Document id "${doc.id}" is given twice.`, { id: doc.id });
      seen.add(doc?.id);
      if (doc.collection !== undefined && doc.collection !== this.host.collection)
        throw invalid(
          `Document "${doc.id}" names collection "${doc.collection}", not "${this.host.collection}".`,
          { id: doc.id, collection: doc.collection },
        );
      if ("url" in doc || "sha256" in doc) {
        if (typeof doc.id !== "string" || !doc.id)
          throw invalid("A document needs a non-empty id.");
        if (!doc.mediaType)
          throw invalid(`Document "${doc.id}" needs a mediaType.`, { id: doc.id });
        if ("sha256" in doc && !this.o.blobs)
          throw invalid("Ingest by hash requires a blob source.", { id: doc.id });
        this.host.checkPut(doc.mediaType, options);
        works.push({
          id: doc.id,
          work: {
            kind: "fetch",
            origin: PUSH_ORIGIN,
            document: doc,
            fields: doc.fields ?? {},
            ...options,
          },
        });
        continue;
      }
      const read = await readPut(doc, this.host.bodyLimit, within);
      this.host.checkPut(read.doc.mediaType, options);
      works.push({
        id: doc.id,
        work: {
          kind: "put",
          origin: PUSH_ORIGIN,
          payload: this.payload(payloads, doc.id, read.doc),
          fields: read.doc.fields ?? {},
          ...(read.sourcePath !== undefined && { sourcePath: read.sourcePath }),
          ...options,
        },
      });
    }
    if (!works.length) throw invalid("A job needs at least one document.");
    return this.status(await this.enqueue(works, payloads, {}, runId));
  }

  /** As `Index.sync`, with the embedding and the removals left to the job it names. */
  async sync(given: SyncRequest): Promise<SyncResult> {
    const { host } = this;
    const { request, unread } = await withoutReads(given);
    host.checkSync(request);
    const origin = host.originOf(request);
    const { changes, needed, gone } = await this.exclusive(async () => {
      if (request.rebuild) await host.store.dropDamaged?.();
      if (!request.rebuild) await host.assertSameEmbedder();
      const view = pendingView(host.store, (await this.ledger.open(host.collection)).map(input));
      const found = await host.listing(request, view);
      const { store } = stagedStore(host.store, (work) => work());
      await host.cacheSent(request, store);
      await host.checkSent(request, found.changes.stale, store);
      if (request.rebuild) await host.startOver(origin);
      const listed = new Set(request.documents.map((d) => d.id));
      return { ...found, gone: await missingPaths(view, host.collection, origin, listed) };
    });
    const sent = new Map(request.documents.map((d) => [d.id, d]));
    const payloads = new Map<string, Uint8Array>();
    const works: { id: string; work: Work }[] = gone.map((id) => ({
      id,
      work: { kind: "remove", origin },
    }));
    for (const doc of changes.stale) {
      const whole = sent.get(doc.id)!;
      if (whole.content === undefined) continue;
      works.push({
        id: doc.id,
        work: {
          kind: "sync",
          origin,
          payload: this.payload(payloads, doc.id, whole),
          version: doc.version,
          meta: documentMeta(doc, host.fields),
          fields: doc.fields ?? {},
          ...(request.vectorsBy && { vectorsBy: request.vectorsBy }),
          ...(request.transcriber !== undefined && { transcriber: request.transcriber }),
        },
      });
    }
    const finish: Finish = needed.length ? {} : { origin, head: request.head ?? "" };
    const job = works.length ? await this.enqueue(works, payloads, finish) : undefined;
    // Nothing is left to do, so the listing is what the collection was built from.
    if (!job) await this.exclusive(() => this.recordBuilt(finish, Number.POSITIVE_INFINITY));
    if (job !== undefined)
      return { job, ...(needed.length && { needed }), ...(unread.length && { unread }) };
    return {
      needed,
      written: 0,
      removed: 0,
      embeddedImages: 0,
      embeddedTexts: 0,
      embeddedAudio: 0,
      embeddedVideo: 0,
      transcribedS: 0,
      ...(unread.length && { unread }),
    };
  }

  /** A direct write, made under the caller's writer, is later than every open item for its documents. */
  supersede(ids: string[]): Promise<number> {
    return this.ledger.supersede(this.host.collection, ids);
  }

  /** Looks again at the jobs that wait for a later write: a job ended, or items were withdrawn. */
  stir() {
    this.stirred++;
    if (!this.held.size) return;
    for (const job of this.held)
      if (this.waiting.has(job)) this.waiting.set(job, { at: 0, failures: 0 });
    this.held.clear();
    this.drive();
  }

  private payload(payloads: Map<string, Uint8Array>, id: string, value: unknown): string {
    const bytes = encode(value);
    const limit = Math.min(resultLimit, this.host.bodyLimit);
    if (bytes.byteLength > limit)
      throw new GroveIndexError("payload_too_large", `Document "${id}" is too large for a job.`, {
        hint:
          limit < resultLimit
            ? "Split it, or give the server more memory."
            : "Give its https URL, or its hash from the blob source.",
        details: { id, size: bytes.byteLength, limit },
      });
    const sha256 = sha256Hex(bytes);
    payloads.set(sha256, bytes);
    return sha256;
  }

  private async enqueue(
    works: { id: string; work: Work }[],
    payloads: Map<string, Uint8Array>,
    finish: Finish,
    runId?: string,
  ): Promise<string> {
    const { files } = this.o;
    const inputs = works.map(({ id, work }) => ({
      collection: this.host.collection,
      id,
      operation: work.kind === "remove" ? ("remove" as const) : ("put" as const),
      ...this.versions,
      details: work,
    }));
    // The same request is the same job while its result stands. Later writes make it a new one.
    let request = runId;
    for (;;) {
      const rows = await this.ledger.read(this.queue.id(inputs, request, finish));
      if (!rows.length) break;
      if (await this.stands(rows)) return rows[0]!.job;
      request = `${request ?? ""}#${rows[0]!.sequence}`;
    }
    await several(payloads, ([sha256, bytes]) =>
      files.save(inputName(this.host.collection, sha256), bytes),
    );
    const job = await this.queue.submit(inputs, request, finish);
    // A job finishing meanwhile may have dropped a payload the ledger did not name yet.
    await several(payloads, async ([sha256, bytes]) => {
      if (!(await files.has(inputName(this.host.collection, sha256))))
        await files.save(inputName(this.host.collection, sha256), bytes);
    });
    this.wake(job);
    return job;
  }

  private async stands(rows: IngestItem[]): Promise<boolean> {
    if (rows.some((row) => ["failed", "cancelled", "superseded"].includes(row.state))) return false;
    if ((await this.later(rows)).size) return false;
    if (rows.some((row) => (input(row).details as { patch?: unknown } | undefined)?.patch))
      return false;
    const settled = rows.filter((row) => row.state === "committed");
    const held = new Map<string, SourceRow>();
    for (let i = 0; i < settled.length; i += 256) {
      const paths = settled.slice(i, i + 256).map((row) => row.id);
      for (const row of await this.host.store.sourcesByPaths(this.host.collection, paths))
        held.set(row.path, row);
    }
    // A patch wipes the digest: what was sent then is no longer what is there.
    return settled.every((row) =>
      row.operation === "put" ? held.get(row.id)?.meta.split(":", 1)[0] : !held.has(row.id),
    );
  }

  private async later(rows: IngestItem[]) {
    const later = new Map<number, "replaced" | "waits">();
    for (let i = 0; i < rows.length; i += 256)
      for (const [sequence, state] of await this.ledger.later(rows.slice(i, i + 256)))
        later.set(sequence, state);
    return later;
  }

  private wake(job: string) {
    this.waiting.set(job, { at: 0, failures: 0 });
    this.drive();
  }

  private drive() {
    this.wakeup.resolve();
    if (this.stopping.signal.aborted) return;
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
  }

  /** One step at a time, the oldest due job first. */
  private async run() {
    while ((this.recovery || this.waiting.size) && !this.stopping.signal.aborted) {
      this.wakeup = Promise.withResolvers<void>();
      const now = Date.now();
      const { recovery } = this;
      if (recovery && recovery.at <= now) {
        try {
          await this.recover();
          this.recovery = undefined;
        } catch {
          this.recovery = later(recovery);
        }
        continue;
      }
      const due = [...this.waiting].find(([, { at }]) => at <= now);
      if (due) {
        await this.step(...due);
        continue;
      }
      const turns = [...this.waiting.values(), ...(this.recovery ? [this.recovery] : [])];
      // Waiting to retry never keeps a process alive: the ledger remembers.
      const timer = setTimeout(
        this.wakeup.resolve,
        Math.max(1, Math.min(...turns.map(({ at }) => at)) - now),
      );
      timer.unref();
      await this.wakeup.promise;
      clearTimeout(timer);
    }
  }

  private step(job: string, turn: Turn) {
    const { onStep } = this.o;
    if (!onStep) return this.work(job, turn);
    const op = new Operation();
    return operate(op, () => this.work(job, turn)).finally(() => onStep(job, op));
  }

  private async work(job: string, turn: Turn) {
    let next: Turn | undefined;
    try {
      const { stirred } = this;
      const { outcome, nextAt, waits } = await this.queue.step(job, this.processor);
      this.blocked.delete(job);
      if (outcome !== "running") this.stir();
      if (waits) {
        this.held.add(job);
        this.blocked.set(job, {
          code: "conflict",
          message: "Its documents were written again since. It waits to see how those writes end.",
        });
      }
      for (const name of this.spent) await this.o.files.drop(name);
      this.spent.clear();
      // `stir` looks sooner. A later write can also end long before its job does.
      if (outcome === "running")
        next = {
          at: waits && this.stirred === stirred ? Date.now() + RETRY_MS : (nextAt ?? 0),
          failures: 0,
        };
    } catch (error) {
      next = later(turn);
      const reason = shown(
        error instanceof GroveIndexError
          ? error
          : new GroveIndexError("unavailable", "The index could not be written."),
      );
      this.blocked.set(job, reason);
      const op = operation();
      if (op) {
        op.outcome = reason.code;
        op.pauses++;
        if (!(error instanceof GroveIndexError)) op.failure = failureOf(error);
      }
    }
    // A control or a resend during the step asked for another look at once.
    if (this.waiting.get(job) !== turn) return;
    if (next) this.waiting.set(job, next);
    else this.waiting.delete(job);
  }

  private async read(work: Exclude<Work, { kind: "remove" }>): Promise<Prepared> {
    const { host } = this;
    if (work.kind === "fetch") {
      const { document } = work;
      const { url, sha256, ...rest } = document as SourceReference & {
        url?: string;
        sha256?: string;
      };
      const { bytes } = await resolveIngestSource(
        url === undefined ? { sha256: sha256! } : { url },
        this.o.blobs,
        { maxBytes: Math.min(resultLimit, host.bodyLimit) },
      );
      return this.canonical({ ...rest, bytes: Buffer.from(bytes).toString("base64") }, work);
    }
    const bytes = await this.o.files.load(inputName(host.collection, work.payload));
    if (!bytes) throw new GroveIndexError("unavailable", "The submitted document is missing.");
    if (work.kind === "put") return this.canonical(decode<PutDocument>(bytes), work);
    const seed: SyncRequest = {
      documents: [decode<SyncDocument>(bytes)],
      origin: work.origin,
      ...(work.vectorsBy && { vectorsBy: work.vectorsBy }),
    };
    return { ...host.loadSent(seed), seed };
  }

  private async canonical(
    doc: PutDocument,
    { client, sourcePath }: PutOptions & { sourcePath?: string },
  ): Promise<Prepared> {
    const { host } = this;
    const { source, loaded, warnings } = await canonicalizePut(
      doc,
      host.fields,
      client ? { client } : {},
      host.bodyLimit,
      sourcePath,
      host.spaces.find((space) => space.passageModel)?.passageModel,
    );
    return { doc: source, loaded, warnings };
  }

  private async price(items: IngestItem[]): Promise<Price> {
    if (!this.host.hosted) return { usd: 0 };
    let usd = 0;
    for (const item of items) {
      const work = item.details as Work;
      if (work.kind === "remove") continue;
      let price: Price;
      try {
        const { doc, loaded } = await this.read(work);
        price = await this.host.price(doc, loaded);
      } catch {
        // The item itself fails with this error, or succeeds at a price not known now.
        return "unknown";
      }
      if (price === "unknown") return price;
      usd += price.usd;
    }
    return { usd };
  }

  private async process(item: IngestItem) {
    const work = item.details as Work;
    if (work.kind === "remove") return Buffer.alloc(0);
    const began = performance.now();
    try {
      return await this.embed(work, item);
    } finally {
      const op = operation();
      if (op) op.computeMs += performance.now() - began;
    }
  }

  private async embed(work: Exclude<Work, { kind: "remove" }>, item: IngestItem) {
    const { host } = this;
    const { store: base, collection: tree, fields } = host;
    const { doc, loaded, seed, warnings = [] } = await this.read(work);
    const unread: UnreadDocument[] = warnings.map((w) => ({ id: doc.id, ...w }));
    // In this order: a removal leaves the index before the queue calls it committed, so one that
    // ends in between is either still open here or gone from there.
    const removedBefore = await this.ledger.removedBefore(item);
    const [held] = await base.sourcesByPaths(tree, [doc.path]);
    checkOwner(doc.id, held, work.origin);
    if (
      held?.version === doc.version &&
      held.meta.split(":", 1)[0] === documentMeta(doc, fields) &&
      !heardOtherwise(held.meta, host.transcriber && hearing(host.transcriber, host.language)) &&
      // What is there now may be gone when this is committed.
      !removedBefore
    )
      return { bytes: Buffer.alloc(0), counts: {}, unread };

    const { store, staged } = stagedStore(base, (write) => this.exclusive(() => base.batch(write)));
    for (const [embedder, vectors] of this.canaries)
      await store.cacheVectors(embedder, [...vectors.values()]);
    if (seed) {
      await host.cacheSent(seed, store);
      await host.checkSent({ ...seed, transcriber: work.transcriber }, [doc], store);
    }
    const kept: string[] = [];
    const counts: Counts = {};
    const refresh = async (into: Store, content: LoadedDocument, whole: boolean) => {
      const stats = await refreshTree({
        store: into,
        embedders: host.spaces,
        ...(whole &&
          host.transcriber && {
            transcriber: host.transcriber,
            transcriberNamed: work.transcriber === host.transcriber.id,
            ...(host.language !== undefined && { language: host.language }),
          }),
        source: { origin: work.origin, list: async () => [doc], load: async () => content },
        fields,
        tree,
        changes: { stale: [doc], previous: new Map() },
        partial: true,
        span: !whole,
        recordBuiltFrom: false,
        ...(whole && { partly: unread }),
      });
      for (const name of COUNTED) counts[name] = (counts[name] ?? 0) + stats[name];
    };
    // A long source is embedded span by span, each kept as it ends, so a retry repeats only one.
    const spans = ingestSpans(
      { ...loaded, bytes: Buffer.from(loaded.sha256 ?? sha256Hex(loaded.bytes)) },
      this.versions,
    );
    if (spans.length > 1) {
      for (const { key, views } of spans) {
        const name = spanName(tree, key, this.versions);
        kept.push(name);
        const done = await this.o.files.load(name);
        if (done) {
          for (const [embedder, vectors] of unpackVectors(decode(done)))
            await store.cacheVectors(embedder, vectors);
          continue;
        }
        const span = stagedStore(store, (write) => write());
        await refresh(span.store, { ...loaded, views }, false);
        await this.o.files.save(name, encode(packVectors(span.staged.vectors)));
        for (const [embedder, vectors] of span.staged.vectors)
          await store.cacheVectors(embedder, [...vectors.values()]);
      }
    }
    await refresh(store, loaded, true);
    this.keepCanaries(staged);
    const bytes = encode({
      spans: kept,
      source: staged.source!,
      rows: staged.rows.map((row) => ({
        ...row,
        vectors: Object.fromEntries(
          Object.entries(row.vectors).map(([space, vec]) => [space, pack(vec)]),
        ),
      })),
      vectors: packVectors(staged.vectors),
    } satisfies Output);
    return { bytes, counts, unread };
  }

  /** The canary is embedded once, not once for each document staged before the first commit. */
  private keepCanaries({ vectors }: StagedWrites) {
    for (const [embedder, held] of vectors)
      for (const [key, vector] of held)
        if (vector.view === CANARY_VIEW) this.canaries.set(embedder, new Map([[key, vector]]));
  }

  private async publish(
    results: { item: IngestItem; bytes: Uint8Array }[],
  ): Promise<IngestFailures> {
    const { store, collection: tree, spaces } = this.host;
    const failures: IngestFailures = new Map();
    const held = new Map(
      (
        await store.sourcesByPaths(
          tree,
          results.map(({ item }) => item.id),
        )
      ).map((row) => [row.path, row]),
    );
    const paths: string[] = [];
    const gone: string[] = [];
    const outputs: Output[] = [];
    const patched: [SourceRow, Record<string, FieldValue>][] = [];
    for (const { item, bytes } of results) {
      try {
        checkOwner(item.id, held.get(item.id), (item.details as Work).origin);
      } catch (error) {
        failures.set(item.sequence, shown(error as GroveIndexError));
        continue;
      }
      if (item.operation === "remove") {
        if (held.has(item.id)) gone.push(item.id);
        continue;
      }
      const { patch } = item.details as Exclude<Work, { kind: "remove" }>;
      if (bytes.byteLength) {
        const output = decode<Output>(bytes);
        if (patch) {
          output.source.meta = markOf(output.source.meta);
          for (const row of output.rows) row.fields = { ...row.fields, ...patch };
        }
        for (const name of output.spans) this.spent.add(name);
        outputs.push(output);
        paths.push(item.id);
      } else if (patch && held.has(item.id)) patched.push([held.get(item.id)!, patch]);
    }
    for (const [source, patch] of patched)
      await patchIndexed(store, tree, [source], patch, this.host.fields);
    if (!paths.length && !gone.length) {
      if (patched.length) await this.host.upkeep(false);
      return failures;
    }
    await store.clearBuiltFrom(tree);
    // One write for them all. Documents that hold the same picture or passage share its vector.
    const vectors = new Map<string, Map<string, CachedVector>>();
    for (const output of outputs)
      for (const [embedder, cached] of unpackVectors(output.vectors)) {
        const held = vectors.get(embedder) ?? new Map<string, CachedVector>();
        vectors.set(embedder, held);
        for (const vector of cached) held.set(`${vector.sha256}\0${vector.view}`, vector);
      }
    for (const [embedder, held] of vectors)
      if (held.size) await store.cacheVectors(embedder, [...held.values()]);
    await store.replacePaths(
      tree,
      [...paths, ...gone],
      outputs.flatMap(({ rows }) =>
        rows.map((row) => ({
          ...row,
          vectors: Object.fromEntries(
            Object.entries(row.vectors).map(([space, vec]) => [space, unpack(vec)]),
          ),
        })),
      ),
    );
    if (gone.length) await store.removeSources(tree, gone);
    if (outputs.length) {
      await store.putSources(outputs.map(({ source }) => source));
      const recorded = await store.embedders();
      const current = spaces.map(embedderRecord);
      const records = recorded.length ? widenedRecords(recorded, current) : current;
      if (records) await store.recordEmbedders(records);
    }
    await this.host.upkeep(false);
    return failures;
  }

  private async finish(finish: Finish, items: IngestItem[]): Promise<void> {
    await this.recordBuilt(finish, items[0]!.sequence, items);
    await this.host.upkeep(true);
    await this.dropPayloads(items);
  }

  /** Called with the writer held: drops what no open item of another job still needs. */
  private async dropPayloads(items: IngestItem[]) {
    const { collection } = this.host;
    const job = items[0]!.job;
    const wanted = new Set(
      payloadsOf((await this.ledger.open(collection)).map(input).filter((r) => r.job !== job)),
    );
    await several(new Set(payloadsOf(items)), async (payload) => {
      if (!wanted.has(payload)) await this.o.files.drop(inputName(collection, payload));
    });
  }

  /**
   * Recorded only when every item of the origin up to here has settled in the index's favour. One
   * that a later write replaced leaves the record to that write.
   */
  private async recordBuilt({ origin, head }: Finish, before: number, own: IngestItem[] = []) {
    if (head === undefined) return;
    if (own.some(({ state }) => state === "failed" || state === "superseded")) return;
    const earlier = (await this.ledger.open(this.host.collection, { failed: true })).filter(
      (item) => item.sequence < before && (input(item).details as Work).origin === origin,
    );
    const later = await this.later(earlier);
    if (earlier.some((item) => later.get(item.sequence) !== "replaced")) return;
    await this.host.store.recordBuiltFrom(this.host.collection, {
      head,
      at: new Date().toISOString(),
    });
  }
}

const payloadsOf = (rows: IngestItem[]) =>
  rows.flatMap(({ details }) => {
    // The record of a removed document holds nothing of it.
    const work = details as Work | undefined;
    return work && "payload" in work ? [work.payload] : [];
  });

/** A ledger row as it was submitted: the queue keeps its own state around the details. */
const input = (row: IngestItem): IngestItem => ({
  ...row,
  details: (row.details as { input?: unknown }).input ?? {},
});
