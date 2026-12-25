import type { Backups } from "./backup.ts";
import { AsyncResource } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BlobSource, type BlobSourceSettings, openBlobSource } from "./blob-source.ts";
import {
  checkedQuery,
  checkFilter,
  checkOrder,
  checkLike,
  checkOutliers,
  type ExampleSearch,
  queryCaps,
  type QueryCaps,
  resolveExamples,
} from "./query-caps.ts";
import type { PutResult } from "./contract/documents.ts";
import type { FindQuery, FindResult } from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobAction, IngestJobStatus } from "./contract/jobs.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import type { RemoveSelector } from "./contract/removal.ts";
import { type ReadOptions, withDeadline } from "./deadline.ts";
import { findAcross } from "./find-across.ts";
import type { FolderSaves } from "./step.ts";
import { confirmedLater, type CopySettings, type Follower } from "./folder-copy.ts";
import { serverUrl } from "./pass-on.ts";
import { GroveIndexError, isDamage } from "./errors.ts";
import type { LanceStore } from "./lance-store.ts";
import { LocalIndex } from "./local.ts";
import { defaultDocumentLimit } from "./memory.ts";
import type { ObjectStoreSettings, StoreSpec } from "./open-store.ts";
import { reindexPlan } from "./local/reindex-plan.ts";
import { Reindex } from "./reindex.ts";
import type { Fields, Provenance } from "./store.ts";
import { serverScope } from "./sandbox.ts";
import { carried, operate, Operation, operation } from "./telemetry.ts";
import { closeIndex, openSurfaceIndex, type SurfaceOptions } from "./surface.ts";
import { checkOwn, own } from "./own.ts";

export type Mcp = {
  (request: Request): Promise<Response>;
  /** @internal */
  forTenant?: (index: Index, state: string) => Mcp;
};

const checkSelector = (selector: RemoveSelector) => {
  if (typeof selector === "object" && !Array.isArray(selector) && "filter" in selector)
    checkOrder(selector);
};

const used = (documents: number) => operation()?.add("documents", documents);

/**
 * A document as a server shows it. The path of a file is its machine's own business, so a `file:`
 * address gives way to the id, as for a document put without one.
 */
function withoutPaths<T extends { id: string; uri: string; provenance?: Provenance }>(found: T): T {
  const shown = found.uri.startsWith("file:") ? { ...found, uri: found.id } : { ...found };
  if (found.provenance) {
    const { sourcePath: _path, sourceUri, ...rest } = found.provenance;
    const kept = sourceUri !== undefined && !sourceUri.startsWith("file:");
    shown.provenance = { ...rest, ...(kept && { sourceUri }) };
  }
  return shown;
}

/** Counts a query and its hits for the operation that asked. */
async function queried(find: Promise<FindResult>): Promise<FindResult> {
  const op = operation();
  op?.add("queries", 1);
  const result = await find;
  if (op) op.hits = (op.hits ?? 0) + result.hits.length;
  return { ...result, hits: result.hits.map((hit) => withoutPaths(hit)) };
}

export interface TenantOptions
  extends Pick<
    SurfaceOptions,
    | "collection"
    | "embedder"
    | "spaces"
    | "models"
    | "speech"
    | "language"
    | "convertWith"
    | "reranker"
    | "rerankWith"
    | "embedWords"
  > {
  queryCaps?: Partial<QueryCaps>;
  /** How long the sandbox may take to read one file or pushed document and cut it into passages, in
   * milliseconds; 600,000 when absent. */
  documentTimeoutMs?: number;
  /** @internal Told what each step of an ingest job used, once it ends. */
  onStep?: (collection: string, job: string, op: Operation) => void;
  /**
   * @internal Told once when a table of the index is found damaged. `repair` is there when every
   * answered save is in the folder's copy: it asks the next start for a restore, and answers
   * whether the copy is fit for one.
   */
  onDamage?: (table: string, repair?: () => Promise<boolean>) => void;
  /** Already-open collections, closed by their owner. Supply either indexes or store. */
  indexes?: Index[];
  /** The store whose selected collection the server opens and closes. */
  store?: StoreSpec;
  /**
   * The embedder to change to, in place of `embedder`, or the one before the change. The server
   * uses whichever of the two the index records.
   */
  nextEmbedder?: SurfaceOptions["embedder"];
  /** Fields the store's collection declares besides the built-in ones. */
  fields?: Fields;
  /** The content-addressed source byte-less views are read from: `<root>/sha256/<hex>`. */
  blobSource?: BlobSourceSettings;
  /** Serves /mcp behind the same authentication and body limit. */
  mcp?: Mcp;
  /** Build an MCP handler over the server's collection, which writes as its HTTP requests do. */
  mcpForIndex?: (index: Index, state: string) => Mcp;
  /**
   * Follows the copy that the store's `copy` names, in the store's folder, and only reads: the
   * server downloads the copy, answers searches from it and keeps up with its writer.
   */
  follow?: boolean;
  /**
   * Has a second server take the index over by itself once the one that writes it is silent. Every
   * server of the index has this setting, and which of them writes is settled at its start. A
   * save waits for the copy. `url` is where the other servers reach this one, to pass on what only
   * the writer can answer. It is passed on with the caller's credential, and only to an address
   * that `peers` holds. With `false`, the servers of the index no longer do this once this one, as
   * a follower, has taken the index over.
   */
  takeOver?: { url?: string; peers?: string[] } | false;
  /** Told once a server that followed the copy writes it. */
  onWriting?: () => void;
  /**
   * Told when this server cannot go on and must be started again: the copy can no longer be
   * followed, as after a reset, or another server took it over from this one (`conflict`).
   */
  onFollowEnd?: (error: unknown) => void;
}

/** This many documents in one put make a job. */
export const LARGE_PUT = 64;

const REMOVAL_LOOK_MS = 30_000;

export const queuedPut = (job: string): PutResult => ({ job });

function known(status: IngestJobStatus | undefined): IngestJobStatus {
  if (!status) throw new GroveIndexError("not_found", "Unknown job.");
  return status;
}

/** An `s3://` place without credentials of its own takes the standard AWS variables. */
export function serverStore<
  T extends
    | (ObjectStoreSettings & { env?: Record<string, string | undefined> })
    | BlobSourceSettings,
>(store: T): T {
  if (!store.uri.startsWith("s3://") || store.credentialsEnv !== undefined) return store;
  return {
    ...store,
    credentialsEnv: {
      accessKeyId: "AWS_ACCESS_KEY_ID",
      secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      ...((store.env ?? process.env).AWS_SESSION_TOKEN && { sessionToken: "AWS_SESSION_TOKEN" }),
    },
  };
}

/** A copy and the place of its snapshots, which takes the copy's credentials when it has none. */
export function copyOf(settings: CopySettings): CopySettings {
  const copy = serverStore(settings);
  const { backup, credentialsEnv } = copy;
  return { ...copy, ...(backup && { backup: { credentialsEnv, env: copy.env, ...backup } }) };
}

/** How long a server that stops still waits for the upkeep and the last publish to the copy. */
const LAST_MS = 5_000;

export class Tenant {
  readonly name = "default";
  readonly indexes = new Map<string, Index>();
  readonly blobs?: BlobSource;
  mcp?: Mcp;
  /** Writes that wait: those of the queue that have not started, and those a folder has not answered. */
  get waiting(): number {
    return this.unstarted + this.saving;
  }
  private unstarted = 0;
  private saving = 0;
  private readonly pending: Array<() => Promise<void>> = [];
  private draining?: Promise<void>;
  private stopped = false;
  private erasing?: NodeJS.Timeout;
  private background?: () => void;
  private readonly idle = Promise.withResolvers<void>();
  private readonly stores = new Set<LanceStore>();
  private readonly working = new Map<Index, FolderSaves>();
  private owned?: Index;
  private scratch?: string;
  private follower?: Follower;

  /** Whether the server follows a copy, and so takes no writes. */
  get follows(): boolean {
    return this.follower !== undefined;
  }

  /** Whether the server takes saves: it neither follows a copy nor lost its own to another server. */
  get writes(): boolean {
    if (this.follows) return false;
    for (const index of this.indexes.values())
      if (index instanceof LocalIndex && index.replaced) return false;
    return true;
  }

  /** The snapshots of the index, on the server that takes them. */
  get backups(): Backups {
    if (this.follows)
      throw new GroveIndexError("store_locked", "This server only follows an index's copy.", {
        hint: "Ask the server that writes the index.",
      });
    for (const store of this.stores) if (store.copy?.backups) return store.copy.backups;
    throw new GroveIndexError("invalid_input", "This server keeps no snapshots.", {
      hint: "Start it with --copy and --backup.",
    });
  }

  /** Begins to set the index back to a snapshot; see `FolderCopy.restore`. */
  restore(id: string, options: { bringBack?: boolean }) {
    // Refuses where there are no snapshots.
    void this.backups;
    const store = [...this.stores].find(({ copy }) => copy?.backups)!;
    return store.copy!.restore(store, id, options);
  }

  /** The addresses this server passes requests on to. */
  peers: string[] = [];

  /** Whether this server stands by, so that it passes on what only the writer can answer. */
  get standsBy(): boolean {
    return this.follower?.standsBy === true;
  }

  /** Where the server that writes the index can be reached, when it says so. */
  get writer(): string | undefined {
    return this.follower?.writer;
  }

  /**
   * Whether this server could take a save now: its models are loaded and its disk has room. One that
   * reads the whole index after a repair counts as able, also when it finds the copy itself damaged:
   * another server would get the same files. With `damaged`, damaged files are no hindrance either:
   * only the server that writes the index repairs it, or takes a rebuild.
   */
  private async able(damaged = false): Promise<boolean> {
    if (this.stopped || !this.indexes.size) return false;
    for (const index of this.indexes.values())
      if (index instanceof LocalIndex) {
        const { lanceStore } = index;
        const unready = async () => {
          try {
            return await index.unready();
          } catch (error) {
            const code = error instanceof GroveIndexError && error.code;
            if (damaged && (isDamage(error) || code === "store_corrupt")) return undefined;
            throw error;
          }
        };
        if (!lanceStore?.unproven && (await unready())) return false;
        if (!(await lanceStore?.hasRoom())) return false;
      }
    return true;
  }

  /** Takes the index over from a writer that has been silent, when this server is able to write. */
  private async standIn(): Promise<void> {
    if (this.promoting || !this.promote) return;
    try {
      if (await this.able(true)) await this.takeOver(true);
    } catch {
      // The status says why, and the count to the next try has begun.
    }
  }

  private promote?: (silent: boolean) => Promise<void>;
  private promoting?: Promise<void>;

  /**
   * Makes a server that follows a copy the one that writes it, in place: searches go on, and
   * saves are taken once this has answered. Only where a save waits for the copy, so that the
   * writer before has confirmed nothing that this one does not hold.
   */
  takeOver(silent = false): Promise<void> {
    if (!this.follower) return Promise.resolve();
    if (!this.promote)
      throw new GroveIndexError(
        "invalid_input",
        "A follower takes its copy over only where a save waits for the copy.",
        { hint: "Start it with --saved-in-copy, or stop the writer and run `gidx adopt`." },
      );
    this.promoting ??= this.promote(silent).finally(() => {
      this.promoting = undefined;
    });
    return this.promoting;
  }

  private reads = 0;
  private readonly caps: QueryCaps;

  private constructor(caps: QueryCaps, blobs?: BlobSource) {
    this.caps = caps;
    this.blobs = blobs;
  }

  static async open(o: TenantOptions): Promise<Tenant> {
    if ((o.indexes === undefined) === (o.store === undefined)) {
      throw new GroveIndexError("invalid_input", "Supply either indexes or a store.");
    }
    if (o.takeOver && !(o.store && "dir" in o.store && o.store.copy))
      throw new GroveIndexError("invalid_input", "A second server needs a folder and a copy.", {
        hint: "Give --index and --copy.",
      });
    if (o.fields !== undefined && o.store === undefined) {
      throw new GroveIndexError("invalid_input", "An open index has declared its fields already.");
    }
    for (const index of o.indexes ?? []) checkOwn("index", index);
    const tenant = new Tenant(
      queryCaps(o.queryCaps),
      o.blobSource && (await openBlobSource(serverStore(o.blobSource))),
    );
    if (o.takeOver) tenant.peers = (o.takeOver.peers ?? []).map((url) => serverUrl(url, "--peer"));
    /** The copy a server follows and may take over. */
    let copy: CopySettings | undefined;
    try {
      if (o.store !== undefined) {
        const given = o.store;
        const ended = o.onFollowEnd ?? (() => {});
        const takeOver = o.takeOver && {
          ...(o.takeOver.url && { url: serverUrl(o.takeOver.url, "--own-url") }),
          able: () => tenant.able(),
          onReplaced: ended,
        };
        const store =
          "dir" in given && given.copy
            ? {
                ...given,
                copy: {
                  ...copyOf(given.copy),
                  ...(takeOver && { savedInCopy: true, takeOver }),
                  ...(o.takeOver === false && { endsTakeOver: true }),
                },
              }
            : given;
        if ("memory" in store) tenant.scratch = await mkdtemp(join(tmpdir(), "gidx-serve-"));
        const dir = "memory" in store ? tenant.scratch! : store.dir;
        let follow = o.follow === true;
        if (takeOver && "dir" in store && store.copy) {
          const { copyBucket } = await import("./folder-copy.ts");
          const { partAtStart } = await import("./take-over.ts");
          const bucket = copyBucket(store.copy);
          try {
            follow = (await partAtStart(bucket, dir, follow)) === "second";
          } finally {
            bucket.close();
          }
        }
        if (follow) {
          if (!("dir" in store) || !store.copy)
            throw new GroveIndexError("invalid_input", "A follower needs a folder and a copy.", {
              hint: "Give --index and --copy.",
            });
          const { Follower } = await import("./folder-copy.ts");
          tenant.follower = await Follower.start(
            dir,
            store.copy,
            ended,
            () => tenant.owned instanceof LocalIndex && tenant.owned.reopen(),
            () => void tenant.standIn(),
          );
          copy = store.copy;
        }
        tenant.owned = await openSurfaceIndex(
          {
            folder: dir,
            index: dir,
            collection: o.collection,
            embedder: o.embedder,
            spaces: o.spaces,
            models: o.models,
            speech: o.speech,
            language: o.language,
            convertWith: o.convertWith,
            reranker: o.reranker,
            rerankWith: o.rerankWith,
            embedWords: o.embedWords,
          },
          {
            store: follow ? { dir } : store,
            fields: o.fields,
            bodyLimit: defaultDocumentLimit(),
            ...(follow && { readOnly: true }),
          },
        );
      }
      for (const index of tenant.owned ? [tenant.owned] : o.indexes!) {
        const { collection } = await index.describe();
        if (tenant.indexes.has(collection)) {
          throw new GroveIndexError(
            "invalid_input",
            `Collection "${collection}" is served twice.`,
            {
              details: { collection },
            },
          );
        }
        const first = tenant.indexes.values().next().value;
        if (first && (!(first instanceof LocalIndex) || !first.sharesStore(index))) {
          throw new GroveIndexError("invalid_input", "All collections must share one store root.");
        }
        tenant.indexes.set(collection, index);
      }
      const factory = o.mcpForIndex ?? o.mcp?.forTenant;
      if (factory) {
        const index = tenant.indexes.values().next().value;
        if (!index || tenant.indexes.size !== 1 || (o.mcp && o.mcpForIndex)) {
          throw new GroveIndexError(
            "invalid_input",
            "Index-backed MCP needs one index and one handler.",
          );
        }
        tenant.scratch ??= await mkdtemp(join(tmpdir(), "gidx-serve-"));
        const queued = tenant.served(index);
        const handler = factory(queued, tenant.scratch);
        tenant.mcp = handler.forTenant?.(queued, tenant.scratch) ?? handler;
      } else if (o.mcp) {
        // Opaque handlers may write through an index captured by the caller.
        const handler = o.mcp;
        tenant.mcp = (request) => tenant.queued(() => handler(request));
      }
      for (const index of tenant.indexes.values()) {
        if (index instanceof LocalIndex && index.lanceStore) tenant.stores.add(index.lanceStore);
      }
      await tenant.prepare(o);
      const work = () =>
        serverScope(
          async () => {
            for (const [collection, index] of tenant.indexes) {
              if (!(index instanceof LocalIndex) || !index.durable) continue;
              const jobs = await index.queue({
                ...(tenant.blobs && { blobs: tenant.blobs }),
                ...(o.onStep && { onStep: (job, op) => o.onStep!(collection, job, op) }),
              });
              tenant.working.set(index, jobs);
              const store = index.lanceStore!;
              if (o.onDamage)
                store.onDamage = (table) => {
                  const { copy } = store;
                  o.onDamage!(table, copy?.savedInCopy ? () => copy.askRepair(table) : undefined);
                };
            }
            tenant.background = AsyncResource.bind(() => {
              for (const jobs of tenant.working.values()) jobs.start();
              tenant.tend();
            });
          },
          { timeoutMs: o.documentTimeoutMs },
        );
      await work();
      const { follower } = tenant;
      if (follower?.standsBy)
        for (const index of tenant.indexes.values())
          (index as LocalIndex).standBy(() => ({
            writer: false,
            lacking: 0,
            publishing: (index as LocalIndex).takingOver,
            ...(follower.failure && { error: follower.failure }),
          }));
      if (copy?.savedInCopy)
        tenant.promote = async (silent) => {
          const indexes = [...tenant.indexes.values()] as LocalIndex[];
          for (const index of indexes) index.takingOver = true;
          try {
            if (!(await tenant.follower!.takeOver(silent))) return;
            try {
              for (const index of indexes) await index.becomeWriter(copy!);
            } catch (error) {
              // The folder is the writer's, and this server is not: its next start is.
              if (o.takeOver) o.onFollowEnd?.(error);
              throw error;
            }
          } finally {
            for (const index of indexes) index.takingOver = false;
          }
          tenant.follower = undefined;
          // The jobs that wait and the upkeep are this server's from here on.
          await work();
          tenant.begin();
          o.onWriting?.();
        };
      return tenant;
    } catch (error) {
      await tenant.close();
      throw error;
    }
  }

  /** The index with the other embedders that the settings name. It opens the same folder, and only reads. */
  private other?: LocalIndex;

  private async prepare(o: TenantOptions) {
    const { owned } = this;
    if (!(owned instanceof LocalIndex) || !owned.durable) return;
    const store = owned.lanceStore!;
    if (o.nextEmbedder !== undefined) {
      const dir = store.dir;
      const { queryCaps: _caps, onStep: _step, ...settings } = o;
      const other = await openSurfaceIndex(
        { ...settings, folder: dir, index: dir, embedder: o.nextEmbedder },
        {
          store: { dir },
          fields: o.fields,
          bodyLimit: defaultDocumentLimit(),
          readOnly: true,
          idle: true,
        },
      );
      this.other = other as LocalIndex;
    }
    store.reindex = new Reindex({
      store,
      collection: owned.collection,
      current: owned.spaces,
      ...(this.other && { next: this.other.spaces }),
      ...(this.blobs && { blobs: this.blobs }),
    });
  }

  private changing(): { store: LanceStore; reindex: Reindex } {
    const store = this.owned instanceof LocalIndex ? this.owned.lanceStore : undefined;
    if (!store?.reindex)
      throw new GroveIndexError(
        "invalid_input",
        "Only a server that writes an index in a folder can change its embedders.",
      );
    return { store, reindex: store.reindex };
  }

  /** What a change to the other embedders would do, or how it stands. Spends nothing. */
  async reindex(options?: ReadOptions): Promise<ReindexPlan> {
    return this.read(() =>
      withDeadline(options, async () => {
        const { store, reindex } = this.changing();
        const status = await reindex.status();
        return reindexPlan(store, this.other?.spaces ?? [], status);
      }),
    );
  }

  /** Starts, switches, goes back or finishes the change of embedders. */
  async controlReindex(_action: ReindexAction): Promise<ReindexStatus> {
    this.changing();
    if (!this.other)
      throw new GroveIndexError("invalid_input", "The settings name no other embedder.", {
        hint: "Set GROVEINDEX_NEXT_EMBEDDER, or start the server with --next-embedder.",
      });
    throw new GroveIndexError("unsupported", "The change is not built yet.");
  }

  /**
   * The upkeep of a folder. Every so often it looks for copies of removed documents and for old
   * versions that can go.
   */
  private tend() {
    // An operation of its own, so that a search beside it does not count its requests.
    const tended = (index: LocalIndex) => operate(new Operation(), () => index.tend());
    // Collections opened apart each count the writes that went through them.
    const kept = new Map<unknown, LocalIndex>();
    for (const index of this.indexes.values())
      if (index instanceof LocalIndex && index.durable) kept.set("folder", index);
    if (!kept.size) return;
    const again = (ms: number) => {
      this.erasing = setTimeout(async () => {
        // A refusal, as while another server is the writer, waits for the next look.
        for (const index of kept.values()) await this.queued(() => tended(index)).catch(() => {});
        if (!this.stopped) again(REMOVAL_LOOK_MS);
      }, ms);
      this.erasing.unref();
    };
    again(REMOVAL_LOOK_MS);
  }

  /**
   * Goes on with the waiting jobs and the upkeep, once the server is ready or gets a request. One
   * that starts beside a server that answers, and never gets ready, leaves the index as it is.
   */
  begin() {
    const { background } = this;
    this.background = undefined;
    if (!this.stopped) background?.();
  }

  private admit() {
    if (this.stopped) throw new GroveIndexError("unavailable", "The server is stopping.");
    this.begin();
  }

  /**
   * A save. Where saves wait for the index's copy in a bucket, the wait comes after the save, so
   * that saves made at the same time share one change of the copy.
   */
  private async saved<T>(work: () => Promise<T>, index: Index): Promise<T> {
    const save = async () => {
      const result = await this.write(index, () => confirmedLater(work));
      if (index instanceof LocalIndex) await index.reported(() => index.confirmed());
      return result;
    };
    const store = index instanceof LocalIndex ? index.lanceStore : undefined;
    return store ? store.beside(save) : save();
  }

  /**
   * A write to a collection. A folder with a ledger orders its own writes, so one to it starts at
   * once, beside the others: none waits while another's document is converted or embedded, and
   * those made at the same time share a commit. A write to any other store takes its turn.
   */
  async write<T>(index: Index, work: () => Promise<T>): Promise<T> {
    if (!this.working.has(index)) return this.queued(work);
    this.admit();
    this.saving++;
    try {
      return await work();
    } finally {
      this.saving--;
      this.rested();
    }
  }

  /** Lets a tenant that stops end, once its reads and its folder's writes in progress have. */
  private rested() {
    if (this.stopped && !this.reads && !this.saving) this.idle.resolve();
  }

  async queued<T>(work: () => Promise<T>): Promise<T> {
    this.admit();
    return this.enqueued(async () => {
      this.admit();
      return work();
    });
  }

  /** Jobs still record the document in progress while the tenant stops. */
  private async enqueued<T>(work: () => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const run = carried(work);
    this.unstarted++;
    this.pending.push(async () => {
      this.unstarted--;
      try {
        resolve(await run());
      } catch (error) {
        reject(error);
      }
    });
    this.draining ??= Promise.resolve().then(() => this.drain());
    return promise;
  }

  private async drain() {
    // Waiting jobs run in request order, each with its own error.
    while (this.pending.length) {
      const batch = this.pending.splice(0, 64);
      for (const job of batch) await job();
    }
    this.draining = undefined;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.erasing);
    this.rested();
  }

  async read<T>(work: () => Promise<T>): Promise<T> {
    this.admit();
    if (this.reads >= this.caps.maxConcurrentReads) {
      throw new GroveIndexError("quota_exceeded", "Too many concurrent reads.", {
        details: { retryAfterMs: 100 },
      });
    }
    this.reads++;
    try {
      return await work();
    } finally {
      this.reads--;
      this.rested();
    }
  }

  /** The store's ingest queue, which every collection shares. */
  async state() {
    const [jobs] = this.working.values();
    return { backlog: await jobs?.backlog() };
  }

  /** The files of the indexes searches rank with, over every collection. */
  indexBytes() {
    const sum = { text: 0, vectors: 0 };
    for (const { indexBytes } of this.stores) {
      sum.text += indexBytes?.text ?? 0;
      sum.vectors += indexBytes?.vectors ?? 0;
    }
    return sum;
  }

  /** The queue a write to this collection goes through; none for a store that keeps no ledger. */
  private jobsOf(index: Index) {
    this.admit();
    return this.working.get(index);
  }

  /** A job of a served collection, and the only one named when given. Other ids are unknown. */
  async job(id: string, collection?: string, action?: IngestJobAction) {
    const reader = this.jobsOf(this.working.keys().next().value as Index);
    if (!reader) return;
    const found = await this.read(() => reader.known(id));
    if (!found || (collection !== undefined && found.collection !== collection)) return;
    const index = this.indexes.get(found.collection);
    const jobs = index && this.jobsOf(index);
    if (jobs) return action ? jobs.control(id, action) : jobs.status(id);
  }

  /** One find over several served collections, each named once. */
  findCollections(names: string[], query: FindQuery): Promise<FindResult> {
    return this.read(async () => {
      const q = checkedQuery(this.caps, query, names.length);
      if (new Set(names).size !== names.length)
        throw new GroveIndexError("invalid_input", "Duplicate collection.");
      const indexes = names.map((name) => this.indexes.get(name)!);
      await indexes[0]!.format?.();
      return queried(findAcross(indexes, q));
    });
  }

  served(index: Index, beforeRead?: () => Promise<unknown>): Index & ExampleSearch {
    const reported = <T>(work: () => Promise<T>) =>
      index instanceof LocalIndex ? index.reported(work) : work();
    const collection = () => [...this.indexes].find(([, held]) => held === index)?.[0] ?? "";
    const read = <T>(work: () => Promise<T>) =>
      this.read(async () => {
        await beforeRead?.();
        return work();
      });
    return own<Index & ExampleSearch>("index", {
      format: index.format?.bind(index),
      warm: (options) => read(() => index.warm(options)),
      describe: (options) => read(() => index.describe(options)),
      collections: (options) => read(() => index.collections(options)),
      status: (options) => read(() => index.status(options)),
      pending: (request) => read(() => index.pending(request)),
      heldViews: (request) => read(() => index.heldViews(request)),
      get: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          const found = await index.get(request);
          return found && withoutPaths(found);
        }),
      list: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          const { documents, ...rest } = await index.list(request);
          return { ...rest, documents: documents.map((found) => withoutPaths(found)) };
        }),
      hasMedia: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          return (await index.hasMedia?.(request)) ?? false;
        }),
      findWithExamples: (query, examples, resolve) =>
        read(async () => {
          const q = checkedQuery(this.caps, query);
          const like = await resolveExamples(this.caps, examples, resolve);
          return queried(index.find({ ...q, like }));
        }),
      find: (query) =>
        read(() => {
          return queried(index.find(checkedQuery(this.caps, query)));
        }),
      exampleVector: (...args) =>
        read(() => {
          checkLike(this.caps, args[0]);
          checkFilter(this.caps, args[2]);
          return index.exampleVector(...args);
        }),
      outliers: (request) =>
        read(() => {
          operation()?.add("queries", 1);
          checkFilter(this.caps, request);
          checkOutliers(this.caps, request.ids);
          return index.outliers(request);
        }),
      sync: async (request) => {
        const jobs = this.jobsOf(index);
        const result = await (jobs
          ? reported(() => jobs.sync(request))
          : this.saved(() => index.sync(request), index));
        if (!("job" in result)) used(result.written);
        return result;
      },
      put: async (documents, options) => {
        const jobs = this.jobsOf(index);
        if (!jobs || [documents].flat().length < LARGE_PUT) {
          const result = await this.saved(() => index.put(documents, options), index);
          if (!("job" in result)) used(result.writtenIds.length);
          return result;
        }
        const { job } = await reported(() => jobs.submit({ documents, ...options }));
        return queuedPut(job);
      },
      submit: async (request) => {
        const jobs = this.jobsOf(index);
        if (!jobs)
          throw new GroveIndexError("invalid_input", "This collection has no ingest jobs.", {
            hint: "Keep the store in a folder.",
          });
        return reported(() => jobs.submit(request));
      },
      job: async (id) => known(await this.job(id, collection())),
      controlJob: async (id, action) => known(await this.job(id, collection(), action)),
      patch: async (selector, fields) => {
        checkSelector(selector);
        const result = await this.saved(() => index.patch(selector, fields), index);
        used(result.patched);
        return result;
      },
      remove: async (selector) => {
        checkSelector(selector);
        const result = await this.saved(() => index.remove(selector), index);
        used(result.removed);
        return result;
      },
    });
  }

  /** Ends the requests in progress. */
  readonly ending = new AbortController();

  /** The jobs start nothing more. Answers once the document each is at is done. */
  async rest(): Promise<void> {
    await Promise.all([...this.working.values()].map((jobs) => jobs.rest()));
  }

  /** Ends the requests and the jobs' documents in progress, then closes what this server opened. */
  async close(): Promise<void> {
    this.stop();
    this.ending.abort();
    await Promise.all([...this.working.values()].map((jobs) => jobs.cut()));
    await Promise.all([...this.working.keys()].map((index) => (index as LocalIndex).stopJobs()));
    await Promise.all([this.draining, this.idle.promise]);
    try {
      await this.follower?.close();
      await this.other?.close();
      if (this.owned instanceof LocalIndex) await this.owned.close({ lastMs: LAST_MS });
      else if (this.owned) await closeIndex(this.owned);
    } finally {
      if (this.scratch) await rm(this.scratch, { recursive: true, force: true });
    }
  }
}
