import type { Backups } from "./backup.ts";
import { AsyncResource } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type BlobSource, type BlobSourceSettings, openBlobSource } from "./blob-source.ts";
import {
  checkedQuery,
  checkFilter,
  checkHeld,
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
import { findIndexes } from "./find-across.ts";
import type { FolderSaves } from "./step.ts";
import { confirmedLater, type CopySettings, type Follower } from "./folder-copy.ts";
import { serverUrl } from "./pass-on.ts";
import { GroveIndexError, isDamage } from "./errors.ts";
import { type LanceStore, retired } from "./lance-store.ts";
import { LocalIndex } from "./local.ts";
import { defaultDocumentLimit } from "./memory.ts";
import type { ObjectStoreSettings, StoreSpec } from "./open-store.ts";
import { reindexPlan } from "./local/reindex-plan.ts";
import { Reindex } from "./reindex.ts";
import type { Fields, Provenance } from "./store.ts";
import { serverScope } from "./sandbox.ts";
import {
  carried,
  type OnBeside,
  type OnPublished,
  type OnUpkeep,
  operate,
  Operation,
  operation,
} from "./telemetry.ts";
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
async function queried(showPaths: boolean, find: Promise<FindResult>): Promise<FindResult> {
  const op = operation();
  op?.add("queries", 1);
  const result = await find;
  if (op) op.hits = (op.hits ?? 0) + result.hits.length;
  if (showPaths) return result;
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
  /** @internal Told when a replaced file could not be deleted from the index folder. */
  onUndeleted?: (error: unknown) => void;
  /** Told when each upkeep of the folder and each publish of its copy begins and is over, on its writer. */
  onBeside?: OnBeside;
  /** @internal Told what each upkeep of the folder did, on its writer. */
  onUpkeep?: OnUpkeep;
  /** @internal Told what each publish of the folder's copy sent, on its writer. */
  onPublished?: OnPublished;
  /** Already-open collections, closed by their owner. Supply either indexes or store. */
  indexes?: Index[];
  /** Keep local file addresses and provenance paths in answers. */
  showPaths?: boolean;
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

const sameSpaces = (a: { id: string; revision: string }[], b: typeof a) =>
  a.length === b.length &&
  a.every((x) => b.some((y) => x.id === y.id && x.revision === y.revision));

/** How long a write waits for a change of embedders that is being completed. */
const CALM_MS = 60_000;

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

  private readonly showPaths: boolean;
  private constructor(showPaths: boolean, caps: QueryCaps, blobs?: BlobSource) {
    this.showPaths = showPaths;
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
      o.showPaths === true,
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
                  ...(o.onPublished && { onPublished: o.onPublished }),
                },
              }
            : given;
        if ("memory" in store) tenant.scratch = await mkdtemp(join(tmpdir(), "gidx-serve-"));
        const dir = "memory" in store ? tenant.scratch! : store.dir;
        if ("dir" in store) tenant.diskLimit = store.diskLimit;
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
            () => {
              for (const index of [tenant.owned, tenant.other])
                if (index instanceof LocalIndex) index.reopen();
            },
            () => void tenant.standIn(),
          );
          copy = store.copy;
        } else if ("dir" in store) tenant.copy = store.copy;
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
            // One that follows can become the writer.
            store: follow ? { dir, diskLimit: tenant.diskLimit } : store,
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
      tenant.onStep = o.onStep;
      if (o.onFollowEnd) tenant.ended = o.onFollowEnd;
      await tenant.openOther(o);
      if (tenant.follows) await tenant.follow();
      else if (await tenant.changed()) await tenant.turn();
      else tenant.watch();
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
              store.onBeside = o.onBeside;
              store.onUpkeep = o.onUpkeep;
              // The copy of an index that was opened before the server has no hook yet.
              if (store.copy) store.copy.onPublished = o.onPublished;
              store.onUndeleted = o.onUndeleted;
              if (o.onDamage)
                store.onDamage = (table) => {
                  const { copy } = store;
                  o.onDamage!(table, copy?.savedInCopy ? () => copy.askRepair(table) : undefined);
                };
            }
            tenant.background = AsyncResource.bind(() => {
              for (const jobs of tenant.working.values()) jobs.start();
              for (const store of tenant.stores) store.reindex?.drive();
              tenant.tend();
            });
          },
          { timeoutMs: o.documentTimeoutMs },
        );
      tenant.work = work;
      await work();
      const { follower } = tenant;
      const followed = () =>
        [...tenant.indexes.values(), tenant.other].flatMap(
          (index) => (index instanceof LocalIndex && index.lanceStore) || [],
        );
      if (follower) {
        follower.onUndeleted = o.onUndeleted;
        for (const store of followed()) {
          store.follows = follower;
          if (o.onDamage)
            store.onDamage = (table) => o.onDamage!(table, () => follower.askRepair());
        }
        // It is ready once all of the folder was read.
        if (tenant.owned instanceof LocalIndex)
          tenant.owned.lanceStore!.unproven = follower.unproven;
      }
      if (follower?.standsBy)
        for (const index of [...tenant.indexes.values(), ...(tenant.other ? [tenant.other] : [])])
          (index as LocalIndex).standBy(() => ({
            writer: false,
            lacking: 0,
            publishing: (index as LocalIndex).takingOver,
            ...(follower.failure && { error: follower.failure }),
          }));
      if (copy?.savedInCopy)
        tenant.promote = async (silent) => {
          const all = () => [...tenant.indexes.values()] as LocalIndex[];
          const indexes = [...all(), ...(tenant.other ? [tenant.other] : [])];
          for (const index of indexes) index.takingOver = true;
          try {
            if (!(await tenant.follower!.takeOver(silent))) return;
            // From here on it looks after its files as a writer does.
            for (const store of followed()) {
              store.follows = store.onDamage = store.damage = undefined;
            }
            try {
              // The writer before may have changed its embedders last.
              await tenant.follow();
              for (const index of all()) await index.becomeWriter(copy!);
            } catch (error) {
              // The folder is the writer's, and this server is not: its next start is.
              if (o.takeOver) o.onFollowEnd?.(error);
              throw error;
            }
          } finally {
            for (const index of indexes) index.takingOver = false;
          }
          tenant.follower = undefined;
          tenant.copy = copy;
          tenant.watch();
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
  /** The most bytes the index folder may take, when that is set. */
  private diskLimit?: number;
  /** The folder's copy, on the server that writes it. */
  private copy?: CopySettings;
  /** Has the jobs and the upkeep of the indexes run here. */
  private work: () => Promise<void> = async () => {};
  private onStep?: TenantOptions["onStep"];
  private ended: (error?: unknown) => void = () => {};
  /** Set while new writes wait for a change of embedders, until that is done. */
  private calm?: Promise<void>;

  private async openOther(o: TenantOptions) {
    const { owned } = this;
    if (o.nextEmbedder === undefined || !(owned instanceof LocalIndex) || !owned.lanceStore) return;
    const { dir } = owned.lanceStore;
    const { collection, spaces, models, speech, language, convertWith } = o;
    const { reranker, rerankWith, embedWords, nextEmbedder: embedder } = o;
    const given = { collection, spaces, models, speech, language, convertWith };
    const other = (await openSurfaceIndex(
      { ...given, reranker, rerankWith, embedWords, folder: dir, index: dir, embedder },
      {
        store: { dir, diskLimit: this.diskLimit },
        fields: o.fields,
        bodyLimit: defaultDocumentLimit(),
        readOnly: true,
        idle: true,
      },
    )) as LocalIndex;
    if (sameSpaces(owned.spaces, other.spaces)) return void (await other.close());
    other.lanceStore!.sharesUndeleted(owned.lanceStore);
    this.other = other;
  }

  /** Whether the index records the other set of embedders. */
  private async changed(): Promise<boolean> {
    const { owned, other } = this;
    if (!other || !(owned instanceof LocalIndex)) return false;
    return sameSpaces(await owned.lanceStore!.embedders(), other.spaces);
  }

  /** The change of embedders, in the server that writes the index. */
  private watch() {
    const { owned, other, blobs, onStep } = this;
    if (!(owned instanceof LocalIndex) || !owned.durable) return;
    const { collection } = owned;
    const store = owned.lanceStore!;
    store.reindex = new Reindex({
      store,
      collection,
      current: owned.spaces,
      ...(other && { next: other.spaces }),
      ...(blobs && { blobs }),
      ...(onStep && { onStep: (job, op) => onStep(collection, job, op) }),
      calm: () => this.calmed(),
      switched: async () => {
        try {
          await this.turn();
          await this.work();
          this.begin();
        } catch (error) {
          // The index has changed, and this server cannot write it: its next start does.
          if (!this.stopped) this.ended(error);
          throw error;
        }
      },
    });
  }

  /** Holds new writes back until the answer is called. Those in progress go on. */
  private async calmed(): Promise<() => void> {
    // The first search after the switch finds its models loaded.
    await this.other?.warm();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.calm = promise;
    for (const jobs of this.working.values()) jobs.still(true);
    return () => {
      this.calm = undefined;
      for (const jobs of this.working.values()) jobs.still(false);
      resolve();
    };
  }

  /** Serves the index with the other embedders in place of this one. */
  private swap() {
    const before = this.owned as LocalIndex;
    const after = this.other!;
    this.owned = after;
    this.other = before;
    this.indexes.set(before.collection, after);
    this.stores.delete(before.lanceStore!);
    this.stores.add(after.lanceStore!);
  }

  /**
   * Turns to the table that counts now. Until it is this server's to write, searches read the one
   * before where they can, and wait otherwise.
   */
  private async turn(): Promise<void> {
    const before = this.owned as LocalIndex;
    const jobs = this.working.get(before);
    clearTimeout(this.erasing);
    // What is under way there ends unsaved, and is made again with the new embedders.
    await jobs?.cut();
    const store = before.lanceStore!;
    store.reindex = undefined;
    store.onDamage = undefined;
    await before.becomeReader();
    const after = this.other!;
    // A table that was dropped and built again has the name of the one it may have open.
    after.reopen();
    for (let tries = 0; ; tries++)
      try {
        await after.becomeWriter(this.copy);
        break;
      } catch (error) {
        const passes = error instanceof GroveIndexError && error.code !== "unavailable";
        // The bucket cannot be reached: no save is taken until it is.
        if (this.stopped || passes || !this.calm) throw error;
        await sleep(Math.min(30_000, 1000 * 2 ** tries), undefined, { ref: false });
      }
    this.swap();
    this.working.delete(before);
    this.watch();
  }

  /** On a server that follows a copy: turns to the other embedders once the writer has. */
  async follow(): Promise<boolean> {
    const before = this.owned;
    if (!this.follows || !(await this.changed())) return false;
    // Another request can have turned meanwhile.
    if (this.owned === before) this.swap();
    return true;
  }

  /** Runs a call again when the index was changed to other embedders meanwhile. */
  async turned<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      // The table before still answers a list or a get, without the saves since the change.
      await this.follow();
      const before = this.owned;
      try {
        return await work();
      } catch (error) {
        if (!this.other || !(error instanceof GroveIndexError)) throw error;
        // It has switched, and the other index is about to take this one's place.
        if (before instanceof LocalIndex && before.lanceStore?.retired) await this.ready();
        if (this.owned !== before && ["embedder_changed", "unavailable"].includes(error.code))
          continue;
        if (error.code !== "embedder_changed") throw error;
        if (!(await this.follow())) await this.ready();
        if (this.owned === before) throw error;
      }
    }
  }

  /** Waits while a change of embedders holds the writes back. */
  private async ready(): Promise<void> {
    if (!this.calm) return;
    const over = new AbortController();
    const late = sleep(CALM_MS, undefined, { signal: over.signal }).then(() => {
      throw new GroveIndexError("unavailable", "The server is changing its embedders.", {
        details: { retryAfterMs: 1000 },
      });
    });
    late.catch(() => {});
    try {
      while (this.calm) await Promise.race([this.calm, late]);
    } finally {
      over.abort();
    }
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
        const { status, back } = await reindex.statusForPlan();
        return reindexPlan(store, this.other?.spaces ?? [], status, back);
      }),
    );
  }

  /** Starts, switches, goes back or finishes the change of embedders. */
  async controlReindex(action: ReindexAction): Promise<ReindexStatus> {
    this.admit();
    const { reindex } = this.changing();
    if (action === "switch") return reindex.anyway();
    if (action === "finish") return reindex.finish();
    return reindex.start(action === "back");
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
      const { result, until } = await this.write(index, () => confirmedLater(work));
      if (index instanceof LocalIndex) await index.reported(() => index.confirmed(until));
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
    await this.ready();
    if (!this.working.has(index)) {
      if (index === this.other) throw retired();
      return this.queued(work);
    }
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
  findCollections(
    names: string[],
    { skipWordEmbedding, ...query }: FindQuery & { skipWordEmbedding?: string[] },
  ): Promise<FindResult> {
    return this.read(async () => {
      const q = checkedQuery(this.caps, query, names.length);
      const selected = new Set(names);
      if (selected.size !== names.length)
        throw new GroveIndexError("invalid_input", "Duplicate collection.");
      const skip = new Set(skipWordEmbedding);
      for (const name of skip)
        if (!selected.has(name))
          throw new GroveIndexError(
            "invalid_input",
            "skipWordEmbedding must name selected collections.",
          );
      const indexes = names.map((name) => this.indexes.get(name)!);
      await indexes[0]!.format?.();
      const skipWords = skip.size ? names.map((name) => skip.has(name)) : undefined;
      return queried(this.showPaths, findIndexes(indexes, q, skipWords));
    });
  }

  served(
    index: Index,
    beforeRead?: () => Promise<unknown>,
    waitForSync = false,
  ): Index & ExampleSearch {
    // A change of embedders puts another index in this one's place.
    const at = (): Index =>
      this.other && (index === this.owned || index === this.other) ? this.owned! : index;
    const collection = () => [...this.indexes].find(([, held]) => held === at())?.[0] ?? "";
    const read = <T>(work: () => Promise<T>) =>
      this.read(async () => {
        await beforeRead?.();
        return this.turned(work);
      });
    const saved = <T>(work: (index: Index) => Promise<T>) =>
      this.turned(() => {
        const now = at();
        return this.saved(() => work(now), now);
      });
    /** What goes through the ledger, and is confirmed there. */
    const queued = <T>(work: (index: Index, jobs?: FolderSaves) => Promise<T>) =>
      this.turned(async () => {
        await this.ready();
        const now = at();
        const jobs = this.jobsOf(now);
        const run = () => work(now, jobs);
        return jobs && now instanceof LocalIndex ? now.reported(run) : run();
      });
    return own<Index & ExampleSearch>("index", {
      format: index.format?.bind(index),
      warm: (options) => read(() => at().warm(options)),
      describe: (options) => read(() => at().describe(options)),
      collections: (options) => read(() => at().collections(options)),
      status: (options) => read(() => at().status(options)),
      pending: (request) => read(() => at().pending(request)),
      heldViews: (request) => read(() => at().heldViews(request)),
      heldDocuments: (request) =>
        read(() => {
          checkFilter(this.caps, request);
          checkHeld(this.caps, request.ids);
          return at().heldDocuments(request);
        }),
      get: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          const found = await at().get(request);
          return this.showPaths ? found : found && withoutPaths(found);
        }),
      list: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          const { documents, ...rest } = await at().list(request);
          return {
            ...rest,
            documents: this.showPaths ? documents : documents.map((found) => withoutPaths(found)),
          };
        }),
      hasMedia: (request) =>
        read(async () => {
          checkFilter(this.caps, request);
          return (await at().hasMedia?.(request)) ?? false;
        }),
      findWithExamples: (query, examples, resolve) =>
        read(async () => {
          const q = checkedQuery(this.caps, query);
          const like = await resolveExamples(this.caps, examples, resolve);
          return queried(this.showPaths, at().find({ ...q, like }));
        }),
      find: (query) =>
        read(() => {
          return queried(this.showPaths, at().find(checkedQuery(this.caps, query)));
        }),
      exampleVector: (...args) =>
        read(() => {
          checkLike(this.caps, args[0]);
          checkFilter(this.caps, args[2]);
          return at().exampleVector(...args);
        }),
      outliers: (request) =>
        read(() => {
          operation()?.add("queries", 1);
          checkFilter(this.caps, request);
          checkOutliers(this.caps, request.ids);
          return at().outliers(request);
        }),
      sync: async (request) => {
        await this.ready();
        // A local MCP caller waits for sync errors. A queued job can instead pause
        // indefinitely for another program with working credentials.
        const result = await (!waitForSync && this.jobsOf(at())
          ? queued((_, jobs) => jobs!.sync(request))
          : saved(async (index) => {
              const jobs = waitForSync && this.jobsOf(index);
              if (!jobs) return index.sync(request);
              const { request: readable, missing } = await jobs.resolveParts(request);
              const written = await index.sync(readable);
              return missing.length ? { ...written, missing } : written;
            }));
        if (!("job" in result)) used(result.written);
        return result;
      },
      put: async (documents, options) => {
        await this.ready();
        if (!this.jobsOf(at()) || [documents].flat().length < LARGE_PUT) {
          const result = await saved((index) => index.put(documents, options));
          if (!("job" in result)) used(result.writtenIds.length);
          return result;
        }
        const { job } = await queued((_, jobs) => jobs!.submit({ documents, ...options }));
        return queuedPut(job);
      },
      submit: async (request) => {
        await this.ready();
        if (!this.jobsOf(at()))
          throw new GroveIndexError("invalid_input", "This collection has no ingest jobs.", {
            hint: "Keep the store in a folder.",
          });
        return queued((_, jobs) => jobs!.submit(request));
      },
      job: async (id) => known(await this.job(id, collection())),
      controlJob: async (id, action) => known(await this.job(id, collection(), action)),
      patch: async (selector, fields) => {
        checkSelector(selector);
        const result = await saved((index) => index.patch(selector, fields));
        used(result.patched);
        return result;
      },
      remove: async (selector) => {
        checkSelector(selector);
        const result = await saved((index) => index.remove(selector));
        used(result.removed);
        return result;
      },
    });
  }

  /** Ends the requests in progress. */
  readonly ending = new AbortController();

  async untilIdle() {
    await Promise.all([...this.working.values()].map((jobs) => jobs.untilIdle()));
  }

  /** The jobs start nothing more. Answers once the document each is at is done. */
  async rest(): Promise<void> {
    await Promise.all([...this.working.values()].map((jobs) => jobs.rest()));
  }

  /** Ends the requests and the jobs' documents in progress, then closes what this server opened. */
  async close(): Promise<void> {
    this.stop();
    this.ending.abort();
    await Promise.all([...this.stores].map((store) => store.reindex?.stop()));
    await Promise.all([...this.working.values()].map((jobs) => jobs.cut()));
    await Promise.all([...this.working.keys()].map((index) => (index as LocalIndex).stopJobs()));
    await Promise.all([this.draining, this.idle.promise]);
    try {
      await this.follower?.close();
      // The previous writer's upkeep and the current writer's last publish share one stop window.
      const closed = await Promise.allSettled(
        [this.other, this.owned].map(async (index) => {
          if (index instanceof LocalIndex) await index.close({ lastMs: LAST_MS });
          else if (index) await closeIndex(index);
        }),
      );
      for (const result of closed) if (result.status === "rejected") throw result.reason;
    } finally {
      if (this.scratch) await rm(this.scratch, { recursive: true, force: true });
    }
  }
}
