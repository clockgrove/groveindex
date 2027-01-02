import { SecretRemoval } from "./remove-secrets.ts";
/**
 * The local backend of the index contract: the existing embedders and stores behind `Index`, the
 * write lock taken inside `sync`, so no caller coordinates writers. Rows of a collection are keyed
 * by document id: the engine's `path` for a document is its id.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReindexAction, ReindexStatus, ReindexPlan } from "./contract/reindex.ts";
import { Reindex, type ReindexOptions } from "./reindex.ts";
import { reindexPlan } from "./local/reindex-plan.ts";
import type { RemovalStatus } from "./removal.ts";
import { endedBy, type ReadOptions, uncut, withDeadline } from "./deadline.ts";
import type { IndexDescription } from "./contract/description.ts";
import type {
  DocumentSelector,
  GetRequest,
  HeldDocumentsRequest,
  HeldDocumentsResult,
  ListRequest,
  ListResult,
  PatchResult,
  PutDocument,
  PutOptions,
  PutWritten,
  StoredDocument,
} from "./contract/documents.ts";
import type {
  Example,
  FindQuery,
  FindResult,
  OutliersRequest,
  OutliersResult,
} from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "./contract/jobs.ts";
import type { RemoveResult, RemoveSelector } from "./contract/removal.ts";
import type { IndexStatus, StatusOptions } from "./contract/status.ts";
import type {
  HeldViewsRequest,
  HeldViewsResult,
  PendingResult,
  SyncRequest,
  SyncWritten,
} from "./contract/sync.ts";
import { type CollectionInfo, listCollections } from "./collections.ts";
import { damaged, GroveIndexError } from "./errors.ts";
import { builtByOthers, outliers, SearchIndex } from "./find.ts";
import type { Confirmed, CopySettings } from "./folder-copy.ts";
import { LanceStore, retired } from "./lance-store.ts";
import type { FolderSaves, StepOptions } from "./step.ts";
import { DEFAULT_BODY_LIMIT } from "./push.ts";
import { openStore } from "./open-store.ts";
import { cacheKey, type Embedder } from "./embedder.ts";
import { VECTOR_TAG } from "./indexer.ts";
import type { FieldValue, FilterTerm, Store } from "./store.ts";
import { operate, Operation, operation } from "./telemetry.ts";
import type { LocalIndexOptions, LocalOptions } from "./local/options.ts";
import { IndexState, invalid, isStore } from "./local/state.ts";
import { readFormat, warm, warmMedia, ready, unready } from "./local/ready.ts";
import { readDescribe } from "./local/describe.ts";
import { checkListing, documents, originOf } from "./local/sent.ts";
import { syncNow } from "./local/sync.ts";
import { readHeldDocuments } from "./local/held-documents.ts";
import { readHeldViews } from "./local/held-views.ts";
import { readPending } from "./local/pending.ts";
import { storeTerms } from "./local/terms.ts";
import { exampleVector } from "./local/examples.ts";
import { readGet, readList, readHasMedia, localPaths } from "./local/read.ts";
import { readFind } from "./local/find.ts";
import { put } from "./local/put.ts";
import { patch, remove } from "./local/change.ts";
import { finishRemoval, tend } from "./local/upkeep.ts";
import { readStatus } from "./local/status.ts";
import { jobs, submit, job, controlJob, queue, stopJobs } from "./local/jobs.ts";
import { OWN, checkOwn } from "./own.ts";

export type { LocalIndexOptions } from "./local/options.ts";

/** The call that is running, by its mark. */
const within = new AsyncLocalStorage<object>();

const wasClosed = (cause?: unknown) =>
  new GroveIndexError("unavailable", "The index was closed.", { cause });

// Even reading a job can start the folder queue.
const writerMethods = [
  "controlJob",
  "finishRemoval",
  "job",
  "jobs",
  "patch",
  "put",
  "remove",
  "submit",
  "sync",
] as const;

/** Makes a call of each of the index's methods one that `close` ends and waits for. */
function reportsDamage(index: LocalIndex): LocalIndex {
  const methods = [
    ...writerMethods,
    "reindex",
    "controlReindex",
    "describe",
    "collections",
    "heldViews",
    "heldDocuments",
    "pending",
    "exampleVector",
    "get",
    "list",
    "hasMedia",
    "find",
    "outliers",
    "status",
    "warm",
    "localPaths",
  ] as const;
  for (const name of methods) {
    const method = index[name] as (...args: unknown[]) => Promise<unknown>;
    const reporting = (...args: unknown[]) => index.call(() => method.apply(index, args));
    Object.defineProperty(index, name, { value: reporting, configurable: true, writable: true });
  }
  return index;
}

export class LocalIndex implements Index {
  readonly backend = "local";
  get [OWN]() {
    return "index" as const;
  }
  readonly collection: string;
  private readonly state: IndexState;
  readonly readsViews = true;

  get passageModel() {
    return this.state.passageModel;
  }

  private constructor(o: LocalOptions, store: Store) {
    this.state = new IndexState(o, store);
    this.collection = this.state.collection;
  }

  private get store(): Store {
    return this.state.store;
  }

  /** Its embedders, one for each space. */
  get spaces(): Embedder[] {
    return this.state.spaces;
  }

  /** @internal Folder versions for the metadata check before reading source files. */
  async folderVersions(): Promise<Map<string, string>> {
    const rows = await this.store.sources(this.collection);
    return new Map(rows.filter((r) => r.origin === "folder").map((r) => [r.path, r.version]));
  }

  /** @internal Only the missing model's space matters, even if other spaces need the bytes. */
  async hasImageVectors(space: Embedder, hashes: string[]): Promise<boolean> {
    const missing = new Set(hashes);
    const keys = [...missing].map((sha256) => ({ sha256, view: VECTOR_TAG.image }));
    const hits = await this.store.cachedVectors(cacheKey(this.collection, space), keys);
    for (const hit of hits) missing.delete(hit.sha256);
    return missing.size === 0;
  }

  /** The store when it is LanceDB's. */
  get lanceStore(): LanceStore | undefined {
    return this.store instanceof LanceStore ? this.store : undefined;
  }

  /** A search or another read of a caller: where a save waits for the folder's copy, it sees what the copy holds. */
  private shown<T>(work: () => Promise<T>): Promise<T> {
    const folder = this.state.folderStore;
    // On a folder this program writes, a read that meets a reset is made again after it.
    return folder ? folder.steady(() => folder.published(work)) : work();
  }

  /**
   * Makes an index that only read a follower's folder the one that writes it and publishes its
   * copy, once the folder has taken the copy over.
   */
  /**
   * Waits until the folder's copy in a bucket has every save made here, where saves wait for it,
   * and with `deleted` until it has let go of what they removed.
   */
  async confirmed(until?: Confirmed): Promise<void> {
    if (this.lanceStore?.retired) throw retired();
    await this.state.folderStore?.copy?.confirmed(undefined, until);
  }

  /** Whether another server has taken over the folder's copy in a bucket: this one takes no saves. */
  get replaced(): boolean {
    return this.state.folderStore?.copy?.isReplaced === true;
  }

  /** Set while the folder takes the copy over, which its status shows as publishing. */
  get takingOver(): boolean {
    return this.state.takingOver;
  }
  set takingOver(value: boolean) {
    this.state.takingOver = value;
  }

  /** Has the status say what this answers of the copy, on a server that stands by to take it over. */
  standBy(says: IndexState["standby"]): void {
    this.state.standby = says;
  }

  async becomeWriter(copy?: CopySettings): Promise<void> {
    const { store } = this;
    if (!(store instanceof LanceStore))
      throw invalid("Only an index in a folder publishes a copy.");
    store.retired = false;
    if (copy) {
      store.unproven = await (await import("./folder-copy.ts")).toRepair(store.dir, copy);
      await store.publishTo(copy);
    }
    this.state.standby = undefined;
    this.state.o.readOnly = false;
    this.state.engine.becomeWriter();
  }

  /**
   * Makes it one that only reads its folder, once the server writes that with other embedders. A
   * save that still waits for the copy here is not confirmed: the new writer publishes it.
   */
  async becomeReader(): Promise<void> {
    const { store } = this;
    if (!(store instanceof LanceStore)) return;
    store.retired = true;
    await this.stopJobs();
    await store.copy?.close();
    store.copy = undefined;
    this.state.o.readOnly = true;
    this.state.engine.becomeReader();
  }

  /** The most bytes of one document it takes. */
  get documentLimit(): number {
    return this.state.o.bodyLimit ?? DEFAULT_BODY_LIMIT;
  }

  /** Whether the index has ingest jobs: it is writable and kept in a folder. */
  get durable(): boolean {
    return this.state.o.readOnly !== true && this.store instanceof LanceStore;
  }

  /** For a program that follows a copy: the tables of the folder were replaced. */
  reopen(): void {
    if (this.store instanceof LanceStore) this.store.reopen();
  }

  sharesStore(other: Index): boolean {
    return other instanceof LocalIndex && this.state.root === other.state.root;
  }

  /** Opens a caller's folder. A server coordinates its own readers and writers. */
  static async openFolder({ next, ...o }: LocalIndexOptions): Promise<LocalIndex> {
    const first = await LocalIndex.open(o);
    const store = first.lanceStore;
    let second: LocalIndex | undefined;
    try {
      if (next && (!store || !first.durable))
        throw invalid("Changing embedders with next needs a writable folder.");
      if (!store) return first;
      const kept = await store.isAside();
      if (!next) {
        if (kept)
          throw new GroveIndexError("embedder_changed", "The folder switched to other embedders.", {
            hint: 'Open with the current embedders and name the earlier ones in next. To go back, use reindex() and controlReindex("back").',
          });
        return first;
      }
      second = await LocalIndex.open({
        ...o,
        embedder: next.embedder,
        spaces: next.spaces ?? [],
        readOnly: true,
      });
      const other = second.lanceStore!;
      if (store.layout.rowsName === other.layout.rowsName)
        throw invalid("next must name different embedders.");
      other.sharesUndeleted(store);
      const switched = await store.counts(other.layout.rowsName);
      const copy = o.store && "dir" in o.store ? o.store.copy : undefined;
      if (kept && !switched) throw invalid("Neither set of embedders matches the current folder.");
      if (switched) {
        await first.becomeReader();
        await second.becomeWriter(copy);
        return second.changingWith(first, copy);
      }
      return first.changingWith(second, copy);
    } catch (error) {
      await Promise.all([first.close(), second?.close()]);
      throw error;
    }
  }

  /** Keep calls on their original reader until they end, even across a switch. */
  private changingWith(other: LocalIndex, copy?: CopySettings): LocalIndex {
    let current: LocalIndex = this;
    let waiting: Promise<void> | undefined;
    let writing = 0;
    let drained: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    const watch = () => {
      current.watchReindex(other, {
        ...(current.state.o.source && { source: current.state.o.source }),
        ...(current.state.blobs && { blobs: current.state.blobs }),
        calm: async (limitMs) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          waiting = promise;
          const release = () => {
            waiting = undefined;
            resolve();
          };
          // Never retire the writer while a conversion or queued save still needs it.
          if (writing && !closing) {
            const drain = Promise.withResolvers<void>();
            drained = drain.resolve;
            const timer = setTimeout(drained, limitMs);
            await drain.promise;
            clearTimeout(timer);
            drained = undefined;
            if (writing) {
              release();
              return undefined;
            }
          }
          return release;
        },
        switched: async () => {
          const before = current;
          const resume = !!before.state.opened;
          await before.becomeReader();
          other.reopen();
          await other.becomeWriter(copy);
          before.lanceStore!.reindex = undefined;
          current = other;
          other = before;
          watch();
          if (resume && !closing) await current.jobs();
        },
      });
    };
    watch();
    const close = async () => {
      // Closing the stores cancels unfinished calls, so the driver must not wait for them.
      drained?.();
      await current.lanceStore!.reindex!.stopAfterBatch();
      await Promise.all([current.close(), other.close()]);
    };
    return new Proxy(this, {
      get(_target, key) {
        if (key === "close") return () => (closing ??= close());
        const value = Reflect.get(current, key);
        if (typeof value !== "function") return value;
        const writer = writerMethods.some((name) => key === name);
        return async (...args: unknown[]) => {
          while (waiting && (writer || !drained)) await waiting;
          if (closing) throw wasClosed();
          const index = current;
          const call = () => Reflect.apply(Reflect.get(index, key), index, args);
          if (!writer) return call();
          writing++;
          try {
            return await call();
          } finally {
            if (--writing === 0) drained?.();
          }
        };
      },
    });
  }

  /** Installs the folder's driver, with the writer's coordination at the switch. */
  watchReindex(
    other: LocalIndex | undefined,
    hooks: Omit<ReindexOptions, "store" | "collection" | "current" | "next">,
  ) {
    const store = this.lanceStore!;
    store.reindex = new Reindex({
      store,
      collection: this.collection,
      current: this.spaces,
      ...(other && { next: other.spaces }),
      ...hooks,
    });
  }

  private change() {
    const driver = this.lanceStore?.reindex;
    if (!driver) throw invalid("To change embedders, open a local folder with next.");
    return driver;
  }

  async reindex(options?: ReadOptions): Promise<ReindexPlan> {
    return withDeadline(options, async () => {
      const driver = this.change();
      const { status, back } = await driver.statusForPlan();
      return reindexPlan(this.lanceStore!, driver.next, status, back);
    });
  }

  async controlReindex(action: ReindexAction): Promise<ReindexStatus> {
    const driver = this.change();
    if (action === "switch") return driver.anyway();
    if (action === "finish") return driver.finish();
    return driver.start(action === "back");
  }

  static async open(o: LocalOptions): Promise<LocalIndex> {
    if (o.reranker) checkOwn("reranker", o.reranker);
    const encoders = [o.embedder, ...(o.spaces ?? [])].filter((space) => space.passageModel);
    if (new Set(encoders.map((space) => space.passageModel)).size > 1) {
      throw invalid("An index supports only one passage model.", {
        spaces: encoders.map((space) => space.id),
      });
    }
    if (o.collection !== undefined && !o.collection.isWellFormed())
      throw invalid("The collection name is not well-formed text.", {});
    if (o.collection?.includes("\0"))
      throw invalid("The collection name holds a NUL character, which no filter can name.", {});
    // A cached vector's key begins with "/" and its collection.
    const rooted = [o.embedder, ...(o.spaces ?? [])].find(({ id }) => id.startsWith("/"));
    if (rooted) throw invalid('An embedder id must not begin with "/".', { id: rooted.id });
    const blobs =
      o.blobSource && (await (await import("./blob-source.ts")).openBlobSource(o.blobSource));
    const spec = o.store ?? { dir: o.dir };
    const store = isStore(spec)
      ? spec
      : await openStore(spec, {
          embedder: o.embedder,
          ...(o.spaces && { spaces: o.spaces }),
          fields: o.fields,
          platform: o.platform,
          importLance: o.importLance,
          ...(o.lockTimeoutMs !== undefined && { lockTimeoutMs: o.lockTimeoutMs }),
          ...(o.readOnly && { readOnly: true }),
        });
    if (o.language !== undefined && o.language.trim() === "") {
      throw invalid("The language must be a non-empty language code.", { language: o.language });
    }
    const index = new LocalIndex(o, store);
    index.state.blobs = blobs;
    index.state.engine = await SearchIndex.open({
      dir: o.dir,
      embedder: o.embedder,
      ...(o.spaces && { spaces: o.spaces }),
      ...(o.transcriber && { transcriber: o.transcriber }),
      source: index.state.wrapped,
      removeSecrets: o.removeSecrets,
      fields: o.fields,
      tree: index.collection,
      ...(index.state.language !== undefined && { language: index.state.language }),
      store,
      platform: o.platform,
      importLance: o.importLance,
      lockTimeoutMs: o.lockTimeoutMs,
      onProgress: o.onProgress,
      readOnly: o.readOnly,
    });
    return reportsDamage(index);
  }

  format(options?: ReadOptions): Promise<IndexStatus["format"]> {
    return readFormat(this.state, options);
  }

  warm(options?: ReadOptions): Promise<Record<string, never>> {
    return warm(this.state, options);
  }

  /** @internal Loads the models that `warm` leaves out: a search by words needs none of them. */
  warmMedia(): Promise<void> {
    return warmMedia(this.state);
  }

  ready(options?: ReadOptions): Promise<boolean> {
    return ready(this.state, options);
  }

  /** @internal What keeps it from being ready, when something does. */
  unready(options?: ReadOptions): Promise<"models" | "store" | "restored" | undefined> {
    return unready(this.state, options);
  }

  collections(options?: ReadOptions): Promise<CollectionInfo[]> {
    return this.shown(() => listCollections(this.store, options));
  }

  async describe(options?: ReadOptions): Promise<IndexDescription> {
    return withDeadline(options, () => readDescribe(this.state));
  }

  /** @internal Whether a rebuild of this collection takes collections that `own` does not name. */
  async rebuildTakes(own: string[]): Promise<boolean> {
    const { store, spaces } = this.state;
    // Damaged tables go whole, whoever's rows they hold.
    if (this.lanceStore?.damage !== undefined) return true;
    if (!(await builtByOthers(store, spaces))) return false;
    return (await store.collections()).some(({ name }) => !own.includes(name));
  }

  /** @internal Compare before a reindex forces unchanged media to be sent again. */
  async folderChanges(request: SyncRequest) {
    const req = this.state.o.removeSecrets ? new SecretRemoval().sync(request) : request;
    const { changes } = await checkListing(
      this.state,
      req,
      documents(req),
      originOf(req),
      this.store,
      true,
    );
    return changes;
  }

  async sync(req: SyncRequest): Promise<SyncWritten> {
    const secrets = this.state.o.removeSecrets ? new SecretRemoval() : undefined;
    const written = await syncNow(this.state, secrets?.sync(req) ?? req, secrets);
    // Where a save waits for the folder's copy, so does this.
    await this.state.folderStore?.copy?.confirmed();
    return written;
  }

  async heldViews(req: HeldViewsRequest): Promise<HeldViewsResult> {
    return withDeadline(req, () => readHeldViews(this.state, req));
  }

  async heldDocuments(request: HeldDocumentsRequest): Promise<HeldDocumentsResult> {
    return withDeadline(request, () =>
      readHeldDocuments(this.state, request, (read) => this.shown(read)),
    );
  }

  async pending(req: SyncRequest & ReadOptions): Promise<PendingResult> {
    return withDeadline(req, () =>
      readPending(this.state, this.state.o.removeSecrets ? new SecretRemoval().sync(req) : req),
    );
  }

  exampleVector(
    ex: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
  ): Promise<number[] | null> {
    return exampleVector(this.state, ex, space, options);
  }

  async get(request: GetRequest): Promise<StoredDocument | null> {
    return withDeadline(request, () => this.shown(() => readGet(this.state, request)));
  }

  async list(request: ListRequest = {}): Promise<ListResult> {
    return withDeadline(request, () => this.shown(() => readList(this.state, request)));
  }

  async hasMedia(
    request: ReadOptions & { sha256: string; filter?: FilterTerm[] },
  ): Promise<boolean> {
    return withDeadline(request, () => this.shown(() => readHasMedia(this.state, request)));
  }

  async find(q: FindQuery): Promise<FindResult> {
    return withDeadline(q, () =>
      this.shown(async () => {
        const result = await readFind(
          this.state,
          this.state.o.removeSecrets && q.words
            ? { ...q, words: new SecretRemoval().text(q.words) }
            : q,
        );
        if (result.hits.length === 0) await this.state.engine.assertNotElsewhere();
        return result;
      }),
    );
  }

  put(documents: PutDocument | PutDocument[], options?: PutOptions): Promise<PutWritten> {
    return put(this.state, documents, options);
  }

  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult> {
    return patch(
      this.state,
      selector,
      this.state.o.removeSecrets ? new SecretRemoval().values(fields) : fields,
    );
  }

  remove(selector: RemoveSelector): Promise<RemoveResult> {
    return remove(this.state, selector);
  }

  /**
   * Finishes what earlier removals still have to do, and says whether every copy is gone. A server
   * does this on its own. With `now` it does not wait for searches that are still running, which
   * may fail.
   */
  finishRemoval(options?: { now?: boolean }): Promise<RemovalStatus> {
    return finishRemoval(this.state, options);
  }

  /** A server's upkeep between writes: it goes on with removals and old versions. */
  tend(): Promise<void> {
    return tend(this.state);
  }

  async outliers(req: OutliersRequest): Promise<OutliersResult> {
    return withDeadline(req, () =>
      this.shown(async () => {
        const r = await outliers([this.state.engine], req.ids, await storeTerms(this.state, req));
        return {
          members: r.members,
          ranking: r.ranking.map((m) => ({ id: m.id, distance: m.distance })),
        };
      }),
    );
  }

  async status(options?: StatusOptions): Promise<IndexStatus> {
    return withDeadline(options, () => this.shown(() => readStatus(this.state, options)));
  }

  localPaths(ids: string[]): Promise<Record<string, string>> {
    return localPaths(this.state, ids);
  }

  /** @internal The engine of its jobs, started: unfinished ones continue at once. */
  jobs(options?: StepOptions): Promise<FolderSaves> {
    return jobs(this.state, options);
  }

  submit(request: IngestRequest): Promise<IngestJobStatus> {
    return submit(this.state, request);
  }

  /** Reads a job. With `start: false`, one that waits is left waiting. */
  job(id: string, options?: { start?: boolean }): Promise<IngestJobStatus> {
    return job(this.state, id, options);
  }

  controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus> {
    return controlJob(this.state, id, action);
  }

  /** @internal As `jobs`, without continuing any. */
  queue(options?: StepOptions): Promise<FolderSaves> {
    return queue(this.state, options);
  }

  /** Stops the jobs after the document in progress. The next save continues them. */
  stopJobs(): Promise<void> {
    return stopJobs(this.state);
  }

  /** The calls in progress, each under a mark of its own. */
  private readonly calls = new Map<object, Promise<unknown>>();
  private readonly closing = new AbortController();
  private closed?: { end: void | Promise<void> };

  /** @internal Runs one call. A damaged file is reported as `store_corrupt`. */
  async call<T>(work: () => Promise<T>): Promise<T> {
    const { signal } = this.closing;
    if (signal.aborted) throw wasClosed();
    const mark = {};
    // What a save waits for the folder's copy counts from here, or from the request it came with.
    const timed = operation() ? work : () => operate(new Operation(), work);
    // A refresh of a store that cannot take its record of the last one back is not cut short.
    const running = within.run(mark, () =>
      this.store.clearBuiltFrom ? endedBy(signal, timed) : uncut(timed),
    );
    this.calls.set(mark, running);
    try {
      return await running;
    } catch (error) {
      void this.lanceStore?.suspect(error);
      const shown = damaged(error, this.lanceStore?.remedy);
      const ended = !(shown instanceof GroveIndexError) || shown.code === "deadline_exceeded";
      throw signal.aborted && ended ? wasClosed(error) : shown;
    } finally {
      this.calls.delete(mark);
    }
  }

  /** @internal Has a failure of work that is no call of the index reported in the same way. */
  async reported<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      void this.lanceStore?.suspect(error);
      throw damaged(error, this.lanceStore?.remedy);
    }
  }

  /**
   * Ends the calls in progress and closes the store. A write that is being committed is finished;
   * any other call fails with `unavailable`, without waiting for a model or another program. The
   * jobs stop after the document in progress. No file of the folder is written after it, and a
   * later call is refused. With `lastMs`, the upkeep in progress and the last publish to the
   * folder's copy are waited for no longer than that.
   */
  close({ lastMs }: { lastMs?: number } = {}): void | Promise<void> {
    this.closed ??= { end: this.end(lastMs) };
    return this.closed.end;
  }

  private end(lastMs?: number): void | Promise<void> {
    // After an embedder switch the previous writer is read-only, but its upkeep may still run.
    const store = this.lanceStore;
    const copy = this.state.folderStore?.copy;
    this.closing.abort(wasClosed());
    if (!this.calls.size && !this.state.opened && !store?.tending && !copy)
      return this.state.engine.close();
    // A call that closes the index does not wait for itself.
    const own = within.getStore();
    const others = [...this.calls].flatMap(([mark, call]) => (mark === own ? [] : [call]));
    return (
      this.stopJobs()
        // A call can hold a lock or have the ledger open until it has ended.
        .then(() => Promise.allSettled(others))
        .then(async () => {
          const last = (async () => {
            await store?.rest();
            // What this program saved goes to the folder's copy before it ends, if the bucket answers.
            await copy?.reach();
          })();
          if (lastMs === undefined) return last;
          const over = new AbortController();
          last.catch(() => {});
          await Promise.race([last, sleep(lastMs, undefined, { signal: over.signal })]).finally(
            () => over.abort(),
          );
        })
        .finally(() => copy?.close())
        .finally(() => this.state.engine.close())
    );
  }
}
