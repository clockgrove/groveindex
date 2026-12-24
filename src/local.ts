/**
 * The local backend of the index contract: the existing embedders and stores behind `Index`, the
 * write lock taken inside `sync`, so no caller coordinates writers. Rows of a collection are keyed
 * by document id: the engine's `path` for a document is its id.
 */
import { markdownToText } from "@clockgrove/groveconvert";
import type { RemovalStatus } from "./removal.ts";
import { checkDeadline, type ReadOptions, withDeadline } from "./deadline.ts";
import { resolve } from "node:path";
import {
  CONTEXT_PASSAGES,
  contextOf,
  passage,
  searchPage,
  textRows,
  textSlice,
  wholeText,
} from "./search-page.ts";
import type {
  EmbedderIdentity,
  IndexDescription,
  SpaceDescription,
} from "./contract/description.ts";
import type {
  DocumentSelector,
  GetRequest,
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
  IndexHit,
  OutliersRequest,
  OutliersResult,
  Passage,
  Signal,
  SpaceLeftOut,
} from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "./contract/jobs.ts";
import type { RemoveResult, RemoveSelector } from "./contract/removal.ts";
import type { DecoderStatus, IndexStatus, StatusOptions } from "./contract/status.ts";
import type {
  HeldViewsRequest,
  HeldViewsResult,
  PendingResult,
  Price,
  SyncContent,
  SyncDocument,
  SyncRequest,
  SyncWritten,
} from "./contract/sync.ts";
import { sourceDocument, fromBase64 } from "./portable.ts";
import { rerank, RERANK_LIMIT, type Reranker } from "./rerank.ts";
import { checkDrift } from "./canary.ts";
import { type CollectionInfo, listCollections } from "./collections.ts";
import {
  cacheKey,
  type Embedder,
  type EmbedderInput,
  hostedOf,
  indexedInputs,
  inputsOf,
  passageModelOf,
  paidWords,
} from "./embedder.ts";
import { meets, patchIndexed } from "./edits.ts";
import { damaged, GroveIndexError } from "./errors.ts";
import { unsupportedFormat } from "./index-format.ts";
import { mediaSeconds } from "./hosted/media.ts";
import { pricesFor, priceOf, type Units } from "./hosted/prices.ts";
import {
  bestViewPerDocument,
  deepRankedLists,
  documentOf,
  fuseInputs,
  hitRows,
  readRows,
  leading,
  named,
  namesOf,
  type ExampleVector,
  pages,
  outliers,
  poolFor,
  type QueryVectors,
  rankAcross,
  RRF_K,
  firstRead,
  bestWithin,
  rowsWithin,
  rankingsFor,
  SearchIndex,
  type SearchIndexOptions,
  startOver,
  storedVector,
  type SignalName,
} from "./find.ts";
import {
  sourceBatches,
  sourceChanges,
  modalityOf,
  type Changes,
  heardBy,
  pendingWork,
  type PendingWork,
  refreshTree,
  publishCheckpoint,
  SOURCE_BATCH,
  recordQueryTerms,
  spacesNeedingTerms,
  TEXT_VIEW,
  VECTOR_TAG,
} from "./indexer.ts";
import type { IngestJobs, JobHost, JobOptions } from "./ingest-jobs.ts";
import type { IngestItem, QueuedFields } from "./ingest-ledger.ts";
import type { CopySettings } from "./folder-copy.ts";
import { LanceStore } from "./lance-store.ts";
import type { Chosen, FolderSaves } from "./step.ts";
import { canonicalizePut, DEFAULT_BODY_LIMIT, readPut } from "./push.ts";
import { openStore, storeLocation, type StoreSpec } from "./open-store.ts";
import { embedding, staged } from "./telemetry.ts";
import {
  DEFAULT_ORIGIN,
  documentInput,
  matchesFieldType,
  type LoadedDocument,
  type LoadedView,
  PUSH_ORIGIN,
  sha256Hex,
  type Source,
  type SourceDocument,
  type ViewKind,
  viewKind,
  type UnreadDocument,
} from "./source.ts";
import { filterTerm } from "./wire.ts";
import {
  numbered,
  tended,
  readForWrite,
  writeBatch,
  type EraseOptions,
  type FieldValue,
  type SourceRow,
  type Fields,
  type FilterTerm,
  type Scalar,
  type Hit,
  type Row,
  type Store,
} from "./store.ts";
import {
  gated,
  heardOtherwise,
  markOf,
  type Transcriber,
  transcriberNotNamed,
} from "./transcriber.ts";
import { checkTerms, resolveWhere, versionOrder } from "./where.ts";

export interface LocalIndexOptions {
  /** The backend's folder. S3 stores coordinate writers in the bucket. */
  dir: string;
  /** The collection's key, chosen by the caller; "default" when absent. */
  collection?: string;
  /** The image-text space: the first of the index's spaces. */
  embedder: Embedder;
  /** Whether a find whose query leaves `embedQuery` out embeds its words in hosted spaces; true when absent. */
  embedWords?: boolean;
  /** Further spaces, each its own embedder; ids are distinct. */
  spaces?: Embedder[];
  /** The factor on the picture model's match odds in a words query's mix; the model's own when absent. A library of mostly pictures may raise it. */
  pictureOdds?: number;
  /** Rescore the leading fused documents for local words-only queries. */
  reranker?: Reranker;
  /** Transcribes the audio of changed documents into transcript views. */
  transcriber?: Transcriber;
  /** The language the collection's speech is in; detected per document when absent. */
  language?: string;
  /** Converter ids the collection's settings name, the only way besides the call a hosted converter runs. */
  convertWith?: string[];
  fields: Fields;
  /** Where the rows live: a StoreSpec for openStore (default { dir }), or an open Store. */
  store?: StoreSpec | Store;
  /** When given, find refreshes the collection from it first, never waiting for another writer. */
  source?: Source;
  /**
   * Whether what these documents were indexed from is unchanged, for an index without a source;
   * `find` and `status` report it as `fresh`. Such an index is fresh once built when absent.
   */
  unchanged?: (documents: SourceRow[]) => Promise<boolean>;
  readOnly?: boolean;
  /** The most bytes a pushed document's body may have; 256 MiB when absent. */
  bodyLimit?: number;
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  /** @internal */
  platform?: SearchIndexOptions["platform"];
  /** @internal */
  importLance?: SearchIndexOptions["importLance"];
}

const isAll = (s: RemoveSelector): s is { all: true } =>
  typeof s === "object" && "all" in s && s.all === true;
const isFilter = (s: RemoveSelector): s is { filter: FilterTerm[] } =>
  typeof s !== "string" && !Array.isArray(s);

const isStore = (s: StoreSpec | Store): s is Store =>
  typeof (s as Store).query === "function" && typeof (s as Store).sources === "function";

const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

/** Makes the index's methods report a damaged file as `store_corrupt`. */
function reportsDamage(index: LocalIndex): LocalIndex {
  const methods = [
    "describe",
    "collections",
    "sync",
    "heldViews",
    "pending",
    "exampleVector",
    "get",
    "list",
    "hasMedia",
    "find",
    "put",
    "patch",
    "remove",
    "outliers",
    "status",
    "warm",
    "localPaths",
    "jobs",
    "submit",
    "job",
    "controlJob",
  ] as const;
  for (const name of methods) {
    const method = index[name] as (...args: unknown[]) => Promise<unknown>;
    const reporting = async (...args: unknown[]) => {
      try {
        return await method.apply(index, args);
      } catch (error) {
        throw damaged(error);
      }
    };
    Object.defineProperty(index, name, { value: reporting, configurable: true, writable: true });
  }
  return index;
}

export class LocalIndex implements Index {
  readonly backend = "local";
  readonly collection: string;
  private readonly o: LocalIndexOptions;
  private readonly store: Store;
  private readonly root: string | Store;
  private readonly spaces: Embedder[];
  readonly readsViews = true;

  get passageModel() {
    return passageModelOf(this.spaces);
  }
  private engine!: SearchIndex;
  private listed = new Map<string, SourceDocument>();

  private constructor(o: LocalIndexOptions, store: Store) {
    this.o = o;
    this.collection = o.collection ?? "default";
    this.store = store;
    const spec = o.store ?? { dir: o.dir };
    if (isStore(spec) || "memory" in spec) this.root = store;
    else {
      const place = storeLocation(spec);
      this.root = place.remote
        ? JSON.stringify([place.dir, place.storageOptions?.endpoint, place.storageOptions?.region])
        : resolve(place.dir);
    }
    this.spaces = [o.embedder, ...(o.spaces ?? [])];
    const source = o.source;
    const wrapped: Source = {
      ...(source?.origin !== undefined && { origin: source.origin }),
      list: async () => {
        if (source === undefined) return [];
        const docs = await source.list();
        checkDeadline();
        this.listed = new Map(docs.map((d) => [d.id, d]));
        return docs.map((d) => ({ ...d, path: d.id }));
      },
      load: async (doc) => {
        checkDeadline();
        const original = this.listed.get(doc.id);
        if (source === undefined || original === undefined) {
          throw invalid(`The source did not list "${doc.id}".`, { id: doc.id });
        }
        return source.load(original, this.passageModel);
      },
      ...(source?.head && { head: () => source.head!() }),
      ...(source?.changedSince && { changedSince: (c: string) => source.changedSince!(c) }),
      ...(source?.clean && { clean: () => source.clean!() }),
    };
    this.wrapped = wrapped;
  }
  private readonly wrapped: Source;

  get leasedStore() {
    return this.engine.leasedStore;
  }

  /** The store when the index is kept in a folder, where every save goes through the ledger. */
  private get folderStore(): LanceStore | undefined {
    const { store } = this;
    return store instanceof LanceStore && store.folder && !this.o.readOnly ? store : undefined;
  }

  /** A search or another read of a caller: where a save waits for the folder's copy, it sees what the copy holds. */
  private shown<T>(work: () => Promise<T>): Promise<T> {
    return this.folderStore?.published(work) ?? work();
  }

  private async saves(): Promise<FolderSaves> {
    return (await this.queue()) as FolderSaves;
  }

  /**
   * Makes an index that only read a follower's folder the one that writes it and publishes its
   * copy, once the folder has taken the copy over.
   */
  /** Waits until the folder's copy in a bucket has every save made here, where saves wait for it. */
  async confirmed(): Promise<void> {
    await this.folderStore?.copy?.confirmed();
  }

  /** Whether another server has taken over the folder's copy in a bucket: this one takes no saves. */
  get replaced(): boolean {
    return this.folderStore?.copy?.isReplaced === true;
  }

  /** Set while the folder takes the copy over, which its status shows as publishing. */
  takingOver = false;

  async becomeWriter(copy: CopySettings): Promise<void> {
    const { store } = this;
    if (!(store instanceof LanceStore) || !store.folder)
      throw invalid("Only an index in a folder publishes a copy.");
    await store.publishTo(copy);
    this.o.readOnly = false;
    this.engine.becomeWriter();
  }

  /** The most bytes of one document it takes. */
  get documentLimit(): number {
    return this.o.bodyLimit ?? DEFAULT_BODY_LIMIT;
  }

  /** Whether the index has ingest jobs: it is writable and kept in a folder or a bucket. */
  get durable(): boolean {
    return this.o.readOnly !== true && this.store instanceof LanceStore;
  }

  /** For a program that follows a copy: the tables of the folder were replaced. */
  reopen(): void {
    if (this.store instanceof LanceStore) this.store.reopen();
  }

  sharesStore(other: Index): boolean {
    return other instanceof LocalIndex && this.root === other.root;
  }

  static async open(o: LocalIndexOptions): Promise<LocalIndex> {
    const encoders = [o.embedder, ...(o.spaces ?? [])].filter((space) => space.passageModel);
    if (new Set(encoders.map((space) => space.passageModel)).size > 1) {
      throw invalid("An index supports only one passage model.", {
        spaces: encoders.map((space) => space.id),
      });
    }
    if (o.collection !== undefined && !o.collection.isWellFormed())
      throw invalid("The collection name is not well-formed text.", {});
    // A cached vector's key begins with "/" and its collection.
    const rooted = [o.embedder, ...(o.spaces ?? [])].find(({ id }) => id.startsWith("/"));
    if (rooted) throw invalid('An embedder id must not begin with "/".', { id: rooted.id });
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
    index.engine = await SearchIndex.open({
      dir: o.dir,
      embedder: o.embedder,
      ...(o.spaces && { spaces: o.spaces }),
      ...(o.transcriber && { transcriber: o.transcriber }),
      source: index.wrapped,
      fields: o.fields,
      tree: index.collection,
      ...(index.language !== undefined && { language: index.language }),
      store,
      platform: o.platform,
      importLance: o.importLance,
      lockTimeoutMs: o.lockTimeoutMs,
      onProgress: o.onProgress,
      readOnly: o.readOnly,
    });
    return reportsDamage(index);
  }

  private identity(e: Embedder = this.o.embedder): EmbedderIdentity {
    return { id: e.id, revision: e.revision, dimension: e.dimension, paid: e.paid === true };
  }

  private get language(): string | undefined {
    return this.o.language?.trim();
  }

  private gatedTranscriber(): boolean {
    return this.o.transcriber !== undefined && gated(this.o.transcriber);
  }

  private anyPaid(): boolean {
    return this.spaces.some((e) => e.paid === true);
  }

  format(options?: ReadOptions): Promise<IndexStatus["format"]> {
    return withDeadline(options, async () => {
      if (!this.store.format) throw unsupportedFormat();
      return this.store.format();
    });
  }

  warm(options?: ReadOptions): Promise<Record<string, never>> {
    return withDeadline(options, async (signal) => {
      await this.store.warm?.(signal);
      for (const space of this.spaces) {
        checkDeadline();
        await space.warm?.();
      }
      return {};
    });
  }

  ready(options?: ReadOptions): Promise<boolean> {
    return withDeadline(
      options,
      async () =>
        this.spaces.every((space) => space.ready?.() ?? true) &&
        ((await this.store.ready?.()) ?? false) &&
        (await this.usable()),
    );
  }

  /** Fails as every search would on an index of another format, or built by other embedders. */
  private async usable(): Promise<true> {
    await this.store.format?.();
    // Another collection of the store may have been rebuilt with other embedders.
    await this.engine.assertSameEmbedder({ sameTablesOnly: true });
    await this.engine.assertNotElsewhere();
    return true;
  }

  collections(options?: ReadOptions): Promise<CollectionInfo[]> {
    return this.shown(() => listCollections(this.store, options));
  }

  async describe(options?: ReadOptions): Promise<IndexDescription> {
    return withDeadline(options, () => this.readDescribe());
  }

  private async readDescribe(): Promise<IndexDescription> {
    const spaces: SpaceDescription[] = this.spaces.map((e) => {
      const hosted = hostedOf(e);
      return {
        ...this.identity(e),
        inputs: [...indexedInputs(e, this.spaces)],
        ...(e.localQueries === true && { localQueries: true as const }),
        ...(hosted && {
          hosted: {
            ...hosted,
            prices: pricesFor(hosted.route, hosted.vendor, hosted.model).map(
              ({ input, unit, usd, source }) => ({ input, unit, usd, source }),
            ),
          },
        }),
      };
    });
    const t = this.o.transcriber;
    const media: IndexDescription["media"] = [];
    if (spaces.some((x) => x.inputs.includes("image"))) media.push("image");
    if (spaces.some((x) => x.inputs.includes("audio")) || t !== undefined) media.push("audio");
    if (spaces.some((x) => x.inputs.includes("video"))) media.push("video");
    media.push("text");
    return {
      backend: "local",
      collection: this.collection,
      embedder: this.identity(),
      spaces,
      media,
      ...(t && {
        transcriber: {
          id: t.id,
          revision: t.revision,
          ...(t.paid === true && { paid: true as const }),
          ...(t.leavesMachine === true && { leavesMachine: true as const }),
          ...(this.language !== undefined && { language: this.language }),
        },
      }),
      fields: { ...this.o.fields },
      ...(this.o.convertWith !== undefined &&
        this.o.convertWith.length > 0 && { convertWith: [...this.o.convertWith] }),
    };
  }

  private documents(req: SyncRequest): SourceDocument[] {
    const seen = new Set<string>();
    for (const d of req.documents) {
      if (seen.has(d.id)) throw invalid(`Document id "${d.id}" is listed twice.`, { id: d.id });
      seen.add(d.id);
    }
    return req.documents.map(sourceDocument);
  }

  private originOf(req: SyncRequest): string {
    if (req.origin === PUSH_ORIGIN) {
      throw invalid(`The origin "${PUSH_ORIGIN}" is reserved for put.`, { origin: req.origin });
    }
    return req.origin ?? DEFAULT_ORIGIN;
  }

  private pushed(req: SyncRequest, docs: SourceDocument[], withImages: boolean): Source {
    const content = new Map(req.documents.map((d) => [d.id, d.content]));
    return {
      origin: this.originOf(req),
      list: async () => docs,
      head: async () => req.head ?? "",
      load: async (doc) =>
        this.sentContent({ id: doc.id, content: content.get(doc.id) }, withImages),
    };
  }

  private sentContent(
    { id, content: c }: Pick<SyncDocument, "id"> & { content?: SyncContent | undefined },
    withImages: boolean,
  ): LoadedDocument {
    if (c === undefined) throw invalid(`No content was sent for "${id}".`, { id });
    return {
      bytes: new Uint8Array(),
      sha256: c.sha256,
      views: c.views.map((v): LoadedView => {
        const kind = modalityOf(v.kind);
        const view: LoadedView = { view: v.view, sha256: v.sha256 };
        if (v.kind !== undefined) view.kind = v.kind;
        if (v.anchor !== undefined) view.anchor = v.anchor;
        if (v.context !== undefined) view.context = v.context;
        if (v.pixels !== undefined) view.pixels = v.pixels;
        if (v.seconds !== undefined) view.seconds = v.seconds;
        else if ((kind === "audio" || kind === "video") && v[kind] !== undefined) {
          const seconds = mediaSeconds(fromBase64(v[kind]));
          if (seconds !== undefined) view.seconds = seconds;
        }
        // What is cached under a hash is what has that hash.
        const sent =
          kind === "text"
            ? (v.plain ?? v.text ?? "")
            : withImages && v[kind] !== undefined
              ? fromBase64(v[kind])
              : undefined;
        if (sent !== undefined && sha256Hex(sent) !== v.sha256)
          throw invalid(`View "${v.view}" of "${id}" does not match its sha256.`, {
            id,
            view: v.view,
          });
        if (kind === "text") {
          view.text = v.text ?? "";
          if (v.plain !== undefined) view.plain = v.plain;
        } else if (v.read && v[kind] === undefined) {
          view.read = v.read;
          if (v.size !== undefined) view.size = v.size;
        } else {
          const bytes =
            withImages && v[kind] !== undefined ? fromBase64(v[kind]) : new Uint8Array();
          view[kind] = bytes;
        }
        return view;
      }),
    };
  }

  private async checkListing(
    req: SyncRequest,
    docs: SourceDocument[],
    origin: string,
    store: Store = this.store,
  ) {
    const contents = new Map(req.documents.map((d) => [d.id, d.content]));
    const changes = await sourceChanges(
      store,
      this.collection,
      docs,
      origin,
      this.o.fields,
      req.rebuild,
      (d) => contents.get(d.id) !== undefined,
      heardBy(this.listening()),
    );
    const needed = changes.stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
    return { contents, changes, needed };
  }

  async sync(req: SyncRequest): Promise<SyncWritten> {
    const written = await this.syncNow(req);
    // Where a save waits for the folder's copy, so does this.
    await this.folderStore?.copy?.confirmed();
    return written;
  }

  private async syncNow(req: SyncRequest): Promise<SyncWritten> {
    if (this.o.readOnly) {
      throw invalid("This index is read-only and never writes.");
    }
    const docs = this.documents(req);
    const origin = this.originOf(req);
    this.checkVectors(req);
    const lock = await this.engine.acquireWriter();
    try {
      // Before the number, which reads the documents.
      if (req.rebuild) await this.store.dropDamaged?.();
      return await numbered(this.store, () => this.syncUnder(req, docs, origin));
    } finally {
      await lock.release();
      await this.tidyReleased();
    }
  }

  /** Called with the writer held, under one number: a newer save of a document stands. */
  private async syncUnder(
    req: SyncRequest,
    docs: SourceDocument[],
    origin: string,
  ): Promise<SyncWritten> {
    {
      const { contents, changes, needed } = await readForWrite(this.store, async () => {
        if (!req.rebuild) await this.engine.assertSameEmbedder();
        return this.checkListing(req, docs, origin);
      });
      this.checkTranscriberNamed(req, changes.stale);
      if (req.rebuild) await startOver(this.store, this.spaces, this.collection, origin);
      await this.cacheSent(req, docs);
      await this.requireVectors(changes.stale, contents, changes.previous);
      const unread: UnreadDocument[] = [];
      const stats = await refreshTree({
        store: this.store,
        embedders: this.spaces,
        ...(this.o.transcriber && {
          transcriber: this.o.transcriber,
          transcriberNamed: req.transcriber === this.o.transcriber.id,
          ...(this.language !== undefined && { language: this.language }),
        }),
        source: this.pushed(req, docs, true),
        fields: this.o.fields,
        tree: this.collection,
        onProgress: this.o.onProgress,
        changes,
        skip: new Set(needed),
        unread,
        recordBuiltFrom: needed.length === 0,
      });
      if (needed.length === 0) {
        await this.store.recordBuiltFrom(this.collection, {
          head: req.head ?? "",
          at: new Date().toISOString(),
        });
      }
      await this.supersede(
        changes.stale.filter((d) => contents.get(d.id) !== undefined).map((d) => d.id),
      );
      if (stats.written + stats.removed > 0) await tended(this.store);
      // The vectors a paid rebuild needs again are kept until every document is back.
      await this.tidyAfterWrite({
        removed: stats.removed > 0,
        now: req.rebuild === true && !this.spaces.some((e) => e.paid === true),
        built: needed.length === 0,
      });
      return {
        needed,
        ...(unread.length > 0 && { unread }),
        written: stats.written,
        removed: stats.removed,
        embeddedImages: stats.embeddedImages,
        embeddedTexts: stats.embeddedTexts,
        embeddedAudio: stats.embeddedAudio,
        embeddedVideo: stats.embeddedVideo,
        transcribedS: stats.transcribedS,
      };
    }
  }

  /**
   * Refuses, before anything is written, a sync that would run a gated transcriber it did not
   * name: one whose stale documents send audio. (`syncSource` asks `pending()` before its first,
   * content-less request.)
   */
  private checkTranscriberNamed(req: SyncRequest, docs: SourceDocument[]): void {
    const t = this.o.transcriber;
    if (t === undefined || !gated(t) || req.transcriber === t.id) return;
    const contents = new Map(req.documents.map((d) => [d.id, d.content]));
    // A document with its own transcript views is never transcribed, so is not audible.
    const audible = docs.some((d) => {
      const views = contents.get(d.id)?.views ?? [];
      return (
        !views.some((v) => v.kind === "transcript") &&
        views.some((v) => v.kind === "audio" && (v.read || (v.audio ?? "").length > 0))
      );
    });
    if (audible) throw transcriberNotNamed(t);
  }

  private checkVectors(req: SyncRequest): void {
    const byId = new Map(this.spaces.map((e) => [e.id, e]));
    const asked = (vs: Record<string, number[]> | undefined): [string, number[]][] =>
      Object.entries(vs ?? {});
    const sent = req.documents.some(
      (d) =>
        asked(d.content?.textVectors).length > 0 ||
        d.content?.views.some((v) => asked(v.vectors).length > 0),
    );
    if (!sent) return;
    const bad = (vec: number[], dimension: number) =>
      !Array.isArray(vec) || vec.length !== dimension || !vec.every(Number.isFinite);
    const check = (
      space: string,
      vec: number[],
      what: string,
      where: Record<string, unknown>,
    ): void => {
      const e = byId.get(space);
      const by = req.vectorsBy?.find((x) => x.id === space);
      if (e === undefined || by === undefined || by.revision !== e.revision) {
        throw new GroveIndexError(
          "embedder_changed",
          `The request's vectors name the space "${space}", which this index does not have as such.`,
          {
            details: {
              expected: this.spaces.map(({ id, revision }) => ({ id, revision })),
              got: req.vectorsBy ?? null,
            },
          },
        );
      }
      if (bad(vec, e.dimension)) {
        throw invalid(
          `${what} has a ${space} vector that is not ${e.dimension} finite numbers.`,
          where,
        );
      }
    };
    for (const d of req.documents) {
      for (const [space, vec] of asked(d.content?.textVectors)) {
        check(space, vec, `Document "${d.id}"`, { id: d.id, view: TEXT_VIEW });
      }
      for (const v of d.content?.views ?? []) {
        for (const [space, vec] of asked(v.vectors)) {
          check(space, vec, `Document "${d.id}" view "${v.view}"`, { id: d.id, view: v.view });
        }
      }
    }
  }

  private async cacheSent(
    req: SyncRequest,
    docs: SourceDocument[],
    store: Store = this.store,
  ): Promise<void> {
    const byId = new Map(docs.map((d) => [d.id, d]));
    const rows = new Map<string, { sha256: string; view: string; vec: Float32Array }[]>();
    const add = (space: string, sha256: string, view: string, vec: number[]) => {
      const e = this.spaces.find((x) => x.id === space);
      if (e === undefined) return;
      const key = cacheKey(this.collection, e);
      rows.set(key, [...(rows.get(key) ?? []), { sha256, view, vec: Float32Array.from(vec) }]);
    };
    for (const d of req.documents) {
      const doc = byId.get(d.id);
      if (d.content === undefined || doc === undefined) continue;
      for (const v of d.content.views) {
        for (const [space, vec] of Object.entries(v.vectors ?? {})) {
          add(space, v.sha256, VECTOR_TAG[modalityOf(v.kind)], vec);
        }
      }
      for (const [space, vec] of Object.entries(d.content.textVectors ?? {})) {
        add(space, sha256Hex(documentInput(doc, this.o.fields, d.content.views)), TEXT_VIEW, vec);
      }
    }
    for (const [key, vectors] of rows) await store.cacheVectors(key, vectors);
  }

  async heldViews(req: HeldViewsRequest): Promise<HeldViewsResult> {
    return withDeadline(req, () => this.readHeldViews(req));
  }

  private async readHeldViews(req: HeldViewsRequest): Promise<HeldViewsResult> {
    if (!req || !Array.isArray(req.views) || !req.views.every((h) => typeof h === "string")) {
      throw invalid("heldViews needs views: an array of view content hashes.");
    }
    const kind = req.kind ?? "image";
    if (kind !== "image" && kind !== "audio" && kind !== "video") {
      throw invalid(
        `heldViews asks after "image", "audio" or "video", not ${JSON.stringify(kind)}.`,
      );
    }
    const hashes = [...new Set(req.views)];
    const taking = this.spaces.filter((e) => inputsOf(e).includes(kind));
    // A transcriber needs an audio view's bytes whenever its document is rewritten.
    if (taking.length === 0 || (kind === "audio" && this.o.transcriber !== undefined)) {
      return { views: [] };
    }
    let held = new Set(hashes);
    for (const space of taking) {
      checkDeadline();
      const hits = await this.store.cachedVectors(
        cacheKey(this.collection, space),
        hashes.map((sha256) => ({ sha256, view: VECTOR_TAG[kind] })),
      );
      const here = new Set(hits.map((h) => h.sha256));
      held = new Set([...held].filter((h) => here.has(h)));
    }
    return { views: hashes.filter((h) => held.has(h)) };
  }

  private async requireVectors(
    stale: SourceDocument[],
    contents: Map<string, SyncContent | undefined>,
    known: Map<string, { sha256: string; meta: string }>,
    store: Store = this.store,
  ): Promise<void> {
    for (const d of stale) {
      const c = contents.get(d.id);
      if (c === undefined) continue;
      const was = known.get(d.path);
      if (was?.sha256 === c.sha256) continue;
      for (const v of c.views) {
        const modality = modalityOf(v.kind);
        if (modality === "text" || v[modality] !== undefined || v.read) continue;
        for (const space of this.spaces.filter((e) => inputsOf(e).includes(modality))) {
          const [hit] = await store.cachedVectors(cacheKey(this.collection, space), [
            { sha256: v.sha256, view: VECTOR_TAG[modality] },
          ]);
          if (!hit) {
            throw invalid(
              `Document "${d.id}" view "${v.view}" has no ${modality} and no cached ${space.id} vector.`,
              { id: d.id, view: v.view },
            );
          }
        }
      }
    }
  }

  async pending(req: SyncRequest & ReadOptions): Promise<PendingResult> {
    return withDeadline(req, () => this.readPending(req));
  }

  private async readPending(req: SyncRequest & ReadOptions): Promise<PendingResult> {
    const docs = this.documents(req);
    const origin = this.originOf(req);
    if (!req.rebuild) await this.engine.assertSameEmbedder();
    checkDeadline();
    const { changes, needed } = await this.checkListing(req, docs, origin);
    checkDeadline();
    if (needed.length > 0) {
      return {
        needed,
        images: 0,
        texts: 0,
        audio: 0,
        video: 0,
        spaces: this.spaces.map((e) => ({
          space: e.id,
          images: 0,
          texts: 0,
          audio: 0,
          video: 0,
        })),
        price: { usd: 0 },
        audioWindows: 0,
        transcribeS: 0,
        fingerprint: "",
      };
    }
    checkDeadline();
    const work = await this.pendingOf(this.pushed(req, docs, false), changes, req.rebuild);
    return { needed: [], ...work, ...this.priced(work) };
  }

  private pendingOf(source: Source, changes: Changes, rebuild?: boolean): Promise<PendingWork> {
    return pendingWork({
      store: this.store,
      embedders: this.spaces,
      ...this.listening(),
      source,
      changes,
      fields: this.o.fields,
      tree: this.collection,
      ...(rebuild !== undefined && { rebuild }),
      measure: (e) => {
        if (!hostedOf(e)) return undefined;
        const count = (e as { countTokens?: (text: string) => number }).countTokens;
        return count ? { tokens: count } : {};
      },
    });
  }

  private priced(work: PendingWork): Pick<PendingResult, "spaces" | "price"> {
    const spaces: PendingResult["spaces"] = work.spaces.map(({ measured, ...w }) => {
      const e = this.spaces.find((x) => x.id === w.space);
      const hosted = e && hostedOf(e);
      if (!hosted) return w;
      // Each measure is absent when uncounted (no tokenizer, an unreadable image header, media
      // without a time anchor), and priceOf then reports "unknown", never an estimate.
      const units: Units = {
        texts: w.texts,
        images: w.images,
        audio: w.audio,
        video: w.video,
        ...measured,
      };
      const price = priceOf(units, pricesFor(hosted.route, hosted.vendor, hosted.model));
      return { ...w, units, price };
    });
    const price: Price = spaces.some((s) => s.price === "unknown")
      ? "unknown"
      : { usd: spaces.reduce((n, s) => n + (typeof s.price === "object" ? s.price.usd : 0), 0) };
    return { spaces, price };
  }

  private listening() {
    return {
      ...(this.o.transcriber && { transcriber: this.o.transcriber }),
      ...(this.language !== undefined && { language: this.language }),
    };
  }

  /** Whether a source wrote any document; with `heardBy`, a recording something else heard. */
  private async fromElsewhere(heardBy?: string): Promise<boolean> {
    if (this.store.hasOthers) return this.store.hasOthers(this.collection, PUSH_ORIGIN, heardBy);
    return (await this.store.sources(this.collection)).some(
      (s) => s.origin !== PUSH_ORIGIN && (heardBy === undefined || heardOtherwise(s.meta, heardBy)),
    );
  }

  private async fresh(): Promise<boolean> {
    if (this.o.source === undefined) {
      if ((await this.store.builtFrom(this.collection)) === undefined) return false;
      const { unchanged } = this.o;
      const by = heardBy(this.listening());
      if (unchanged === undefined && by === undefined) return true;
      // Pushed documents cannot be read again here, so they do not make the source stale.
      if (by !== undefined && (await this.fromElsewhere(by))) return false;
      return unchanged === undefined || unchanged(await this.store.sources(this.collection));
    }
    if ((this.anyPaid() || this.gatedTranscriber()) && !this.o.readOnly) return false;
    return (await this.engine.refresh()).fresh;
  }

  private spaceNamed(name: string | undefined): Embedder {
    const space = name === undefined ? this.o.embedder : this.spaces.find((e) => e.id === name);
    if (space === undefined) {
      throw invalid(`This index has no space "${name}".`, {
        space: name,
        spaces: this.spaces.map((e) => e.id),
      });
    }
    return space;
  }

  /** The vector of an example in one space, or null when the space has none for it. */
  private async vectorIn(
    ex: Example,
    space: Embedder,
    embedQuery = false,
    filter: FilterTerm[] = [],
  ): Promise<Float32Array | null> {
    if ("vector" in ex) {
      const v = ex.vector;
      if (
        !Array.isArray(v) ||
        v.length !== space.dimension ||
        !v.every((x) => typeof x === "number" && Number.isFinite(x))
      ) {
        throw invalid(`A vector example needs ${space.dimension} finite numbers in ${space.id}.`, {
          space: space.id,
          dimension: space.dimension,
        });
      }
      return Float32Array.from(v);
    }
    if ("image" in ex || "audio" in ex) {
      const modality = "image" in ex ? "image" : "audio";
      if (!inputsOf(space).includes(modality)) return null;
      const bytes = fromBase64("image" in ex ? ex.image : ex.audio);
      if (space.paid === true && !embedQuery) {
        checkDeadline();
        const found = await this.store.query({
          filter: [
            { field: "tree", op: "=", value: this.collection },
            ...filter,
            { field: "sha256", op: "=", value: sha256Hex(bytes) },
          ],
          kinds: [modality],
          vectors: true,
          limit: 1000,
        });
        return storedVector(found, space.id) ?? null;
      }
      const embed = modality === "image" ? space.embedImages : space.embedAudio;
      if (embed !== undefined) await this.recordQueryTerms([space]);
      checkDeadline();
      return ((await embed?.call(space, [bytes])) ?? [])[0] ?? null;
    }
    const field = "id" in ex ? "id" : "uri" in ex ? "uri" : "sha256";
    const value = "id" in ex ? ex.id : "uri" in ex ? ex.uri : ex.sha256;
    checkDeadline();
    const found = await this.store.query({
      filter: [
        { field: "tree", op: "=", value: this.collection },
        ...filter,
        { field, op: "=", value },
      ],
      vectors: true,
      limit: 1000,
    });
    return storedVector(found, space.id) ?? null;
  }

  /** The record widened before `embedding` sends a query under "provider-terms" (see `recordQueryTerms`). */
  private recordQueryTerms(embedding: Embedder[]): Promise<void> {
    return recordQueryTerms(this.store, this.spaces, embedding, {
      readOnly: this.o.readOnly === true,
      lock: () => this.engine.acquireWriter(),
    });
  }

  async exampleVector(
    ex: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
  ): Promise<number[] | null> {
    return withDeadline(options, async () => {
      const filter = options?.filter ? await this.storeTerms({ filter: options.filter }) : [];
      const vec = await this.vectorIn(
        ex,
        this.spaceNamed(space),
        options?.embedQuery === true,
        filter,
      );
      return vec === null ? null : Array.from(vec);
    });
  }

  /** The vectors an example ranks by, one per space that has one; none at all is a refusal. */
  private async exampleVectors(
    ex: Example,
    position: number,
    embedQuery: boolean,
    filter: FilterTerm[],
    left?: Map<string, SpaceLeftOut>,
  ): Promise<ExampleVector[]> {
    const spaces = "vector" in ex ? [this.spaceNamed(ex.space)] : this.spaces;
    const out: ExampleVector[] = [];
    for (const space of spaces) {
      checkDeadline();
      const value = await this.vectorIn(ex, space, embedQuery, filter);
      if (value !== null) out.push({ space: space.id, value, example: position });
      else if (!embedQuery && space.paid === true && ("image" in ex || "audio" in ex)) {
        if (inputsOf(space).includes("image" in ex ? "image" : "audio"))
          left?.set(`${space.id}\0example`, {
            space: space.id,
            input: "example",
            reason: "not_asked",
          });
      }
    }
    if (out.length > 0) return out;
    const media = "image" in ex ? "image" : "audio" in ex ? "audio" : undefined;
    if (media !== undefined && spaces.some((e) => e.paid === true && inputsOf(e).includes(media))) {
      const bytes = fromBase64("image" in ex ? ex.image : (ex as { audio: string }).audio);
      throw new GroveIndexError(
        "invalid_input",
        `This ${media} is not in the index, and a paid embedder embeds nothing for a query.`,
        { details: { sha256: sha256Hex(bytes), reason: "not_indexed" } },
      );
    }
    throw invalid(`No indexed media for ${JSON.stringify(ex)}.`, { example: ex });
  }

  private async terms(q: Pick<FindQuery, "filter" | "where">): Promise<FilterTerm[]> {
    const fields = this.o.fields;
    return [
      ...(q.where === undefined
        ? []
        : await resolveWhere(q.where, fields, this.store, this.collection)),
      ...checkTerms(q.filter ?? [], fields),
      { field: "tree", op: "=" as const, value: this.collection },
    ];
  }

  /**
   * The terms as a store can compare them: a term on an ordered version names the values it allows
   * among the matching rows. The store still checks each row's own value as it reads it.
   */
  private async storeTerms(q: Pick<FindQuery, "filter" | "where">): Promise<FilterTerm[]> {
    const filter = await this.terms(q);
    const fields = this.o.fields;
    const allowed = new Map<FilterTerm, Set<Scalar>>();
    for (const term of filter) if (versionOrder(term, fields)) allowed.set(term, new Set());
    if (allowed.size === 0) return filter;
    for await (const page of pages({ store: this.store, filter }, fields))
      for (const { row } of page)
        for (const [{ field }, values] of allowed) values.add(row.fields[field] as Scalar);
    return filter.map((term) => {
      const values = allowed.get(term);
      return values ? { ...term, op: "in" as const, value: [...values] } : term;
    });
  }

  async get(request: GetRequest): Promise<StoredDocument | null> {
    return withDeadline(request, () => this.shown(() => this.readGet(request)));
  }

  private async readGet(request: GetRequest): Promise<StoredDocument | null> {
    {
      const { id, where, text } = request;
      const filter: FilterTerm[] = [...(request.filter ?? []), { field: "id", op: "=", value: id }];
      const [found] = (await this.readList({ where, filter, limit: 1 })).documents;
      if (!found || text === undefined) return found ?? null;
      const terms = await this.terms({ where, filter });
      checkDeadline();
      const rows = await textRows(this.store, { tree: this.collection, id }, this.o.fields, terms);
      checkDeadline();
      return rows.length > 0
        ? { ...found, text: textSlice(rows, text, this.passageModel !== undefined) }
        : found;
    }
  }

  async list(request: ListRequest = {}): Promise<ListResult> {
    return withDeadline(request, () => this.shown(() => this.readList(request)));
  }

  private async readList(request: ListRequest): Promise<ListResult> {
    const { offset = 0, limit = 20 } = request;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000
    ) {
      throw invalid("Expected a non-negative offset and a limit from 1 to 1000.");
    }
    const filter = await this.terms(request);
    checkDeadline();
    const asked = { store: this.store, filter };
    const found = await leading(asked, this.o.fields);
    checkDeadline();
    if (found.size === 0) await this.engine.assertNotElsewhere();
    const unique = [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const end = offset + limit;
    const documents = (await named(asked, unique.slice(offset, end), this.o.fields)).map((row) => ({
      id: row.id,
      uri: row.uri,
      fields: { ...row.fields, ...row.sidecar },
      ...(row.metadata !== undefined && { metadata: row.metadata }),
    }));
    return { documents, ...(end < unique.length && { nextOffset: end }) };
  }

  async hasMedia(
    request: ReadOptions & { sha256: string; filter?: FilterTerm[] },
  ): Promise<boolean> {
    return withDeadline(request, () => this.shown(() => this.readHasMedia(request)));
  }

  private async readHasMedia(
    request: ReadOptions & { sha256: string; filter?: FilterTerm[] },
  ): Promise<boolean> {
    {
      const filter = await this.storeTerms(request);
      checkDeadline();
      const rows = await this.store.query({
        filter: [...filter, { field: "sha256", op: "=", value: request.sha256 }],
        kinds: ["image", "audio", "video"],
        limit: 1,
      });
      return rows.length > 0;
    }
  }

  async find(q: FindQuery): Promise<FindResult> {
    return withDeadline(q, () =>
      this.shown(async () => {
        const result = await this.readFind(q);
        if (result.hits.length === 0) await this.engine.assertNotElsewhere();
        return result;
      }),
    );
  }

  private async readFind(q: FindQuery): Promise<FindResult> {
    const fields = this.o.fields;
    const examples = q.like === undefined ? [] : [q.like].flat();
    const page = searchPage(q);
    const { limit, mode } = page;
    await this.engine.assertSameEmbedder({ sameTablesOnly: true });
    checkDeadline();
    // A source is refreshed from before the search; comparing a folder can run beside it.
    const freshness = staged("freshness", () => this.fresh());
    freshness.catch(() => {});
    if (this.o.source !== undefined) await freshness;
    checkDeadline();
    const terms = await this.terms(q);
    checkDeadline();
    const builtFrom = (await this.store.builtFrom(this.collection)) ?? null;

    checkDeadline();
    const words = q.words?.trim() ?? "";
    const vectors: QueryVectors = {};
    const left = new Map<string, SpaceLeftOut>();
    if (words !== "" && mode !== "keyword") {
      const paid = this.spaces.filter(paidWords);
      const asked =
        q.embedQuery === true || (q.embedQuery === undefined && this.o.embedWords !== false);
      const reason = q.embedQuery === false ? "query" : "setting";
      let skipped: Embedder[] = asked ? [] : paid;
      let skipReason: SpaceLeftOut["reason"] = reason;
      let free = this.spaces.filter((e) => !paidWords(e) || asked);
      if (asked && q.embedQuery !== true && this.o.readOnly === true) {
        const blocked = await spacesNeedingTerms(this.store, free.filter(paidWords));
        if (blocked.length > 0) {
          skipped = blocked;
          skipReason = "read_only";
          free = free.filter((e) => !blocked.includes(e));
        }
      }
      for (const e of skipped)
        left.set(`${e.id}\0words`, { space: e.id, input: "words", reason: skipReason });
      await this.recordQueryTerms(free.filter(paidWords));
      checkDeadline();
      const embedded = await staged("embed", () =>
        Promise.all(
          free.map((e) =>
            embedding("text", [{}], async () => e.embedQueries?.([words]) ?? e.embedTexts([words])),
          ),
        ),
      );
      if (free.length > 0) {
        vectors.words = Object.fromEntries(free.map((e, i) => [e.id, embedded[i]?.[0]])) as Record<
          string,
          Float32Array
        >;
      }
    }
    checkDeadline();
    if (examples.length > 0) {
      // Result filters may exclude the example itself. Only access terms restrict its lookup.
      const access = await this.storeTerms({ filter: q.filter?.filter((term) => term.access) });
      vectors.examples = (
        await staged("embed", () =>
          Promise.all(
            examples.map((ex, i) =>
              this.exampleVectors(
                ex,
                q.merge?.examples[i] ?? i,
                q.embedQuery === true,
                access,
                left,
              ),
            ),
          ),
        )
      ).flat();
    }

    checkDeadline();
    const candidateLimit = Math.min(q.merge?.limit ?? limit, limit);
    const chosen = this.o.reranker;
    const classify =
      words &&
      !examples.length &&
      !q.merge &&
      (chosen?.hosted !== undefined || !this.spaces.some(hostedOf))
        ? chosen
        : undefined;
    const pool = poolFor(candidateLimit);
    const perDocument = classify?.passages ?? 1;
    const reads = classify?.documents ?? RERANK_LIMIT;
    const rankings = rankingsFor(
      this.spaces,
      mode === "vector" ? "" : words,
      vectors,
      Math.max(pool, poolFor(perDocument > 1 ? reads * perDocument : 0)),
    );
    const asked = [{ store: this.store, filter: terms }];
    let ranked: Hit[];
    let lists: Hit[][] = [];
    let total: number | undefined;
    const signals = new Map<string, Signal[]>();
    if (rankings.length === 0 && mode === "vector") {
      ranked = [];
    } else if (rankings.length === 0) {
      // Keep one extra document for nextCursor. Merges also need the full distinct count.
      const documentIds = q.merge ? new Set<string>() : undefined;
      const rows = await rankAcross(
        asked,
        { limit: page.offset + limit + 1, documentIds },
        {},
        fields,
        this.spaces,
      );
      if (documentIds) total = (q.minScore ?? 0) > 0 ? 0 : documentIds.size;
      ranked = bestViewPerDocument(rows).map((h) => ({ row: h.row, score: 0 }));
    } else {
      // The first pool's order stands as it always was. Documents only deeper reads find follow
      // it, each level appending after the shallower ones, so a page's order does not depend
      // on how deep it reads. A reranker reorders the leading `reads` documents, so with one
      // every page builds the order at least that far and reranks the same window.
      const step = candidateLimit + 1;
      const needed = Math.max(page.offset + candidateLimit + 1, classify ? reads : 0);
      const canonical: Hit[] = [];
      const seen = new Set<string>();
      const read = await firstRead(asked, rankings, mode === "vector" ? "" : words, fields, pool);
      const whole = { tops: read.tops, spaces: this.spaces, pictureOdds: this.o.pictureOdds };
      // Documents that only a ranking without a share found follow all that the others find.
      const mix = { ...whole, shared: true };
      let deep = await deepRankedLists(asked, rankings, fields, { pool, documents: 0 }, read.from);
      for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, mix))) {
        seen.add(documentOf(hit));
        canonical.push(hit);
      }
      for (let target = step; canonical.length < needed && !deep.done; target *= 2) {
        deep = await deepRankedLists(asked, rankings, fields, { pool, documents: target }, deep);
        const finished = (): boolean => canonical.length >= needed || deep.done;
        for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, mix))) {
          const doc = documentOf(hit);
          if (seen.has(doc)) continue;
          if (canonical.length >= target && !finished()) break;
          seen.add(doc);
          canonical.push(hit);
        }
      }
      if (canonical.length < needed)
        for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, whole)))
          if (!seen.has(documentOf(hit))) canonical.push(hit);
      lists = deep.lists;
      // The deeper rows only give a reranker passages: the ranking is the same with or without one.
      const leading = deep.leading;
      ranked = canonical;
      leading.forEach((list, li) => {
        const name = rankings[li] as (typeof rankings)[number];
        bestViewPerDocument(list).forEach((h, i) => {
          const doc = documentOf(h);
          const signal: Signal = { signal: name.signal, rank: i + 1, score: h.score };
          if (name.space !== undefined && name.signal !== "words-fulltext")
            signal.space = name.space;
          if (name.example !== undefined) signal.example = name.example;
          signals.set(doc, [...(signals.get(doc) ?? []), signal]);
        });
      });
    }
    checkDeadline();
    const documents = bestViewPerDocument(ranked);
    // Rerank the same leading window before slicing any page.
    const resolved = new Map<Hit, Hit["row"]>();
    let reranked: FindResult["reranked"];
    if (classify) {
      const groups = await staged("rows", async () => {
        const ranked = documents.slice(0, reads);
        const others = ranked.map((hit) => {
          const own = lists.map((list) => list.filter((h) => documentOf(h) === documentOf(hit)));
          return bestWithin(own, perDocument)
            .map((h) => h.row)
            .filter((row) => row.key !== hit.row.key);
        });
        const [rows, passages] = await Promise.all([
          hitRows(
            asked,
            ranked.map((hit) => hit.row),
            fields,
            { searchText: classify.headings },
          ),
          readRows(asked, others.flat(), fields, { searchText: classify.headings }),
        ]);
        const byKey = new Map(passages.flatMap((row) => (row ? [[row.key, row]] : [])));
        const read = ranked.flatMap((hit, i) => {
          const row = rows[i];
          const more = others[i]!.flatMap((name) => byKey.get(name.key) ?? []);
          return row ? [{ hit, row, more }] : [];
        });
        // A document that is gone since it was ranked gives its place to the next.
        documents.splice(0, ranked.length, ...read.map(({ hit }) => hit));
        return read.map(({ hit, row, more }) => {
          resolved.set(hit, row);
          // A picture or sound has only its file name as text, which says nothing of what it holds.
          return [row, ...more]
            .filter((r) => r.viewKind === "text" || r.viewKind === "transcript")
            .slice(0, perDocument)
            .map((passage) => {
              const own = passage === row ? hit : { ...hit, row: passage };
              resolved.set(own, passage);
              const text = classify.headings
                ? markdownToText(passage.searchText ?? passage.text ?? "")
                : passage.text;
              return { hit: own, text };
            });
        });
      });
      checkDeadline();
      // Documents without a passage to read keep their places; the others fill the rest.
      const places = groups.flatMap((group, i) => (group.length > 0 ? [i] : []));
      if (places.length > 0) {
        try {
          const read = places.map((i) => groups[i]!);
          const reordered = await staged("rerank", () => rerank(words, read, classify));
          reordered.forEach(({ hit }, i) => {
            documents[places[i]!] = hit;
          });
          if (classify.hosted) reranked = { by: classify.hosted.id };
        } catch (err) {
          // A service that is down must not take search with it: the fused order stands.
          if (!classify.hosted) throw err;
          reranked = {
            by: classify.hosted.id,
            error: err instanceof GroveIndexError ? err.code : "rerank_failed",
          };
        }
        checkDeadline();
      }
    }
    const { hits: top, ...continuation } = page.slice(documents);
    const overlaps = this.passageModel !== undefined;
    // The whole text of a hit is wider than its view, but never than what the caller may read.
    const readable = terms.filter((term) => term.access || term.field !== "view");
    checkDeadline();
    const hits = await staged("rows", async () => {
      const unread = top.filter((hit) => !resolved.has(hit));
      const rows = await hitRows(
        asked,
        unread.map((hit) => hit.row),
        fields,
      );
      unread.forEach((hit, i) => {
        if (rows[i]) resolved.set(hit, rows[i]);
      });
      const there = top.filter((hit) => resolved.has(hit));
      return Promise.all(
        there.map(async (candidate, i): Promise<IndexHit> => {
          const { score } = candidate;
          const row = resolved.get(candidate)!;
          checkDeadline();
          const hit: IndexHit = {
            collection: this.collection,
            id: row.id,
            uri: row.uri,
            rank: page.offset + i + 1,
            score,
            view: row.view,
            media: row.viewKind,
            fields: { ...row.fields, ...row.sidecar },
            provenance: row.provenance ?? { origin: DEFAULT_ORIGIN },
            signals: signals.get(documentOf({ row })) ?? [],
          };
          if (row.anchor !== undefined) hit.anchor = row.anchor;
          const text = passage(row, words);
          if (text !== undefined) hit.text = text;
          const wanted = Math.max(q.passages ?? 0, q.context ? CONTEXT_PASSAGES : 0);
          if (wanted > 0) {
            const within = await rowsWithin(asked[0]!, row.id, rankings, fields, wanted + 1);
            const own = within.find((h) => h.row.key === row.key);
            const rest = within.filter((h) => h !== own);
            const matched = [{ row, score: own?.score ?? rest[0]?.score ?? score }, ...rest];
            if (q.passages !== undefined) {
              hit.passages = matched.slice(0, q.passages).map((h): Passage => {
                const { view, viewKind: media, anchor } = h.row;
                const text = passage(h.row, words);
                return {
                  view,
                  media,
                  ...(anchor !== undefined && { anchor }),
                  ...(text !== undefined && { text }),
                  score: h.score,
                };
              });
            }
            if (q.context) {
              const rows = await textRows(this.store, row, fields, readable);
              const best = matched.slice(0, CONTEXT_PASSAGES).map((h) => h.row);
              const context = contextOf(rows, best, words, q.context, overlaps);
              if (context.length > 0) hit.context = context;
            }
          }
          if (q.include?.includes("documentText")) {
            const documentText = await wholeText(this.store, row, fields, readable, overlaps);
            if (documentText !== undefined) hit.documentText = documentText;
          }
          if (row.metadata !== undefined) hit.metadata = row.metadata;
          return hit;
        }),
      );
    });
    const fresh = await freshness;
    // A build that never finished still holds what a source wrote; `put` alone writes none.
    const fromSource = !fresh && builtFrom === null && (await this.fromElsewhere());
    return {
      ...continuation,
      ...(q.merge && {
        merge: {
          limit: candidateLimit,
          ...(total !== undefined && { total }),
        },
      }),
      hits,
      ...(reranked && { reranked }),
      ...(left.size > 0 && { spacesLeftOut: [...left.values()] }),
      fresh,
      indexes: [
        {
          collection: this.collection,
          backend: "local",
          fresh,
          builtFrom,
          ...(fromSource && { fromSource }),
        },
      ],
    };
  }

  async put(documents: PutDocument | PutDocument[], options: PutOptions = {}): Promise<PutWritten> {
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    const limit = this.o.bodyLimit ?? DEFAULT_BODY_LIMIT;
    const given = [documents].flat();
    const seen = new Set<string>();
    for (const d of given) {
      if (seen.has(d?.id)) throw invalid(`Document id "${d.id}" is given twice.`, { id: d.id });
      seen.add(d?.id);
      if (d.collection !== undefined && d.collection !== this.collection) {
        throw invalid(
          `Document "${d.id}" names collection "${d.collection}", not "${this.collection}".`,
          {
            id: d.id,
            collection: d.collection,
          },
        );
      }
    }
    const canonical = new Map<string, LoadedDocument>();
    const docs: SourceDocument[] = [];
    const unread: UnreadDocument[] = [];
    const sent: Awaited<ReturnType<typeof readPut>>[] = [];
    for (const d of given) {
      const read = await readPut(d, limit);
      sent.push(read);
      const { source, loaded, warnings } = await canonicalizePut(
        read.doc,
        this.o.fields,
        options,
        limit,
        read.sourcePath,
        this.passageModel,
      );
      docs.push(source);
      canonical.set(source.id, loaded);
      for (const { code, message } of warnings) unread.push({ id: source.id, code, message });
    }
    const folder = this.folderStore && (await this.saves());
    const lock = folder ? { release: async () => {} } : await this.engine.acquireWriter();
    try {
      const changes = await readForWrite(this.store, async () => {
        await this.engine.assertSameEmbedder();
        return sourceChanges(
          this.store,
          this.collection,
          docs,
          PUSH_ORIGIN,
          this.o.fields,
          false,
          undefined,
          heardBy(this.listening()),
        );
      });
      const stale = new Set(changes.stale.map((d) => d.id));
      const t = this.o.transcriber;
      const named = t !== undefined && options.transcriber === t.id;
      // Refused before anything is written, as sync refuses it.
      if (t !== undefined && gated(t) && !named) {
        const audible = docs.some(
          (d) =>
            stale.has(d.id) &&
            (canonical.get(d.id) as LoadedDocument).views.some(
              (v) => viewKind(v) === "audio" && (v.audio?.length ?? 0) > 0,
            ),
        );
        if (audible) throw transcriberNotNamed(t, "put");
      }
      if (folder) {
        // Written to the ledger first. A step, this program's or another's, commits them.
        const saved = await folder.put(
          docs.map((source, i) => ({
            doc: sent[i]!.doc,
            ...(sent[i]!.sourcePath !== undefined && { sourcePath: sent[i]!.sourcePath }),
            prepared: {
              doc: source,
              loaded: canonical.get(source.id) as LoadedDocument,
              warnings: unread.filter(({ id }) => id === source.id),
            },
          })),
          options,
        );
        return {
          writtenIds: saved.written,
          unchangedIds: saved.unchanged,
          embeddedImages: saved.counts.embeddedImages ?? 0,
          embeddedTexts: saved.counts.embeddedTexts ?? 0,
          embeddedAudio: saved.counts.embeddedAudio ?? 0,
          transcribedS: saved.counts.transcribedS ?? 0,
          ...(saved.unread.length > 0 && { unread: saved.unread }),
        };
      }
      const stats = await refreshTree({
        store: this.store,
        embedders: this.spaces,
        ...(t && {
          transcriber: t,
          transcriberNamed: named,
          ...(this.language !== undefined && { language: this.language }),
        }),
        source: {
          origin: PUSH_ORIGIN,
          list: async () => docs,
          load: async (doc) => canonical.get(doc.id) as LoadedDocument,
        },
        fields: this.o.fields,
        tree: this.collection,
        changes,
        partial: true,
        recordBuiltFrom: false,
        partly: unread,
      });
      await this.supersede(docs.map((d) => d.id));
      await this.upkeep(stats.written > 0);
      return {
        writtenIds: docs.filter((d) => stale.has(d.id)).map((d) => d.id),
        unchangedIds: docs.filter((d) => !stale.has(d.id)).map((d) => d.id),
        embeddedImages: stats.embeddedImages,
        embeddedTexts: stats.embeddedTexts,
        embeddedAudio: stats.embeddedAudio,
        transcribedS: stats.transcribedS,
        ...(unread.length > 0 && { unread }),
      };
    } finally {
      await lock.release();
    }
  }

  private async selectDocuments(
    selector: RemoveSelector,
    remove: boolean,
    candidates?: string[],
  ): Promise<SourceRow[]> {
    const byId = typeof selector === "string" || Array.isArray(selector);
    const wanted = new Set<string>();
    if (byId) {
      for (const id of candidates ?? [selector].flat()) {
        if (typeof id !== "string") throw invalid("Expected a document id.");
        wanted.add(id);
      }
    } else if (remove && isAll(selector)) {
      // Everything goes, whoever added it.
      const rows = await this.store.sources(this.collection);
      const among = candidates && new Set(candidates);
      return among ? rows.filter((row) => among.has(row.path)) : rows;
    } else {
      const parsed = filterTerm
        .array()
        .min(1)
        .safeParse(isFilter(selector) ? selector.filter : undefined);
      if (!parsed.success || "ids" in selector) throw invalid("Expected ids or a nonempty filter.");
      for (const { field } of parsed.data) {
        if (!Object.hasOwn(this.o.fields, field))
          throw invalid(`Unknown filter field "${field}".`, { field });
      }
      // Missing fields never match a mutation, even for !=.
      const filter = await this.terms({
        filter: parsed.data.map((term) => ({ ...term, access: true })),
      });
      if (candidates) filter.push({ field: "id", op: "in", value: candidates });
      for await (const page of namesOf({ store: this.store, filter }, this.o.fields)) {
        for (const { id } of page) wanted.add(id);
      }
    }
    const selected: SourceRow[] = [];
    for await (const { batch, held } of sourceBatches(
      this.store,
      this.collection,
      [...wanted],
      (id) => id,
    )) {
      for (const id of batch) {
        const row = held.get(id);
        if (!row) continue;
        if (remove && row.origin !== PUSH_ORIGIN) {
          if (!byId) continue;
          throw new GroveIndexError(
            "conflict",
            `Document "${id}" is held by origin "${row.origin}".`,
            { details: { id, origin: row.origin } },
          );
        }
        selected.push(row);
      }
    }
    return selected;
  }

  async patch(
    selector: DocumentSelector,
    fields: Record<string, FieldValue>,
  ): Promise<PatchResult> {
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    if (
      !fields ||
      typeof fields !== "object" ||
      Array.isArray(fields) ||
      !Object.keys(fields).length
    ) {
      throw invalid("Expected at least one field to patch.");
    }
    for (const [field, value] of Object.entries(fields)) {
      if (!matchesFieldType(value, this.o.fields[field]))
        throw invalid(`Invalid or undeclared field "${field}".`, { field });
    }
    const { changed, queued } = await this.mutateDocuments(selector, fields);
    return { patched: changed, queued };
  }

  async remove(selector: RemoveSelector): Promise<RemoveResult> {
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    const { changed, queued, job } = await this.mutateDocuments(selector);
    return { removed: changed, queued, at: new Date().toISOString(), ...(job && { job }) };
  }

  /**
   * Finishes what earlier removals still have to do, and says whether every copy is gone. A server
   * does this on its own. With `now` it does not wait for searches that are still running, which
   * may fail.
   */
  async finishRemoval(options: { now?: boolean } = {}): Promise<RemovalStatus> {
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    const due = await this.store.eraseDue?.();
    if (!due && !options.now) return this.removal();
    // A folder's upkeep takes its own lock, beside the saves.
    const lock = this.folderStore ? { release: async () => {} } : await this.engine.acquireWriter();
    try {
      // The files of a removal are replaced first, and deleted at the next look.
      const status = await this.tidy(options);
      return options.now && !status.complete ? await this.tidy(options) : status;
    } finally {
      await lock.release();
    }
  }

  /** Set by a server that calls `tend` after each write to a bucket, so that the write is answered first. */
  afterWrite?: () => void;

  /** Whether a server does the upkeep after the answer. It is told that there is some when `changed`. */
  private tendsLater(changed: boolean): boolean {
    if (!this.afterWrite || !this.leasedStore) return false;
    if (changed) {
      this.leasedStore.tendSoon();
      this.afterWrite();
    }
    return true;
  }

  /** Called with the writer held. */
  private async upkeep(changed: boolean, o?: Parameters<LocalIndex["tidy"]>[0]): Promise<void> {
    if (this.tendsLater(changed)) return;
    if (changed) await tended(this.store);
    await this.tidyAfterWrite(o);
  }

  /**
   * A server's upkeep between writes: with `written` it merges small files and extends the indexes,
   * else it goes on with removals and old versions. Stops between two tables when `pause` says so,
   * and answers whether some is left to do.
   */
  async tend(o: { written?: boolean; pause: () => boolean }): Promise<boolean> {
    const { store } = this;
    if (this.folderStore) {
      this.folderStore.upkeepSoon();
      return false;
    }
    if (!(store instanceof LanceStore) || !(o.written || (await store.eraseDue()))) return false;
    const lock = await this.engine.acquireWriter();
    try {
      if (o.written) return await store.upkeep(o.pause);
      await this.tidy({ pause: o.pause });
      return store.pruningLeft;
    } finally {
      await lock.release();
    }
  }

  private async removal(): Promise<RemovalStatus> {
    return (await this.store.removal?.()) ?? { complete: true };
  }

  /**
   * The write before it stands, so what goes wrong here does not fail it: `status().removal` still
   * says that copies are left, and the next look or `finishRemoval` goes on.
   */
  private async tidyAfterWrite(o?: Parameters<LocalIndex["tidy"]>[0]): Promise<void> {
    const { folderStore } = this;
    if (!folderStore) return void (await this.tidy(o).catch(() => {}));
    // A folder's upkeep runs beside the saves. What a sync removed, and what a rebuild must erase
    // now, wait only for the lock's release.
    if (o?.now || o?.built || o?.removed) this.tidyNext = { ...this.tidyNext, ...o };
    else folderStore.upkeepSoon();
  }

  /** What a folder's write under the step lock left to erase once the lock is released. */
  private tidyNext?: Parameters<LocalIndex["tidy"]>[0];

  private async tidyReleased(): Promise<void> {
    const o = this.tidyNext;
    this.tidyNext = undefined;
    if (o) await this.tidy(o).catch(() => {});
  }

  /** Called with a bucket's writer held, and for a folder without its step lock. */
  private async tidy(o: Omit<EraseOptions, "sweep"> = {}): Promise<RemovalStatus> {
    const { store } = this;
    if (!(store instanceof LanceStore)) return { complete: true };
    if (store.folder) return store.erase(o);
    return store.erase({
      ...o,
      sweep: async (cutoff, removedAt) => {
        const [{ sweepIngest }, { files }] = await Promise.all([
          import("./ingest-sweep.ts"),
          this.queue() as Promise<IngestJobs>,
        ]);
        return sweepIngest(store, files, cutoff, removedAt);
      },
    });
  }

  /**
   * The indexed documents a write is for, and the open items of jobs that hold such a document. An
   * item is judged by what was sent with it, and the write comes after it.
   */
  private async selectWrites(
    selector: RemoveSelector,
    remove: boolean,
    candidates?: string[],
  ): Promise<{ rows: SourceRow[]; items: IngestItem[] }> {
    const rows = await this.selectDocuments(selector, remove, candidates);
    // A removal by id, or of all, withdraws items whether or not it can say what they hold.
    if (!(this.store instanceof LanceStore) || (remove && (isAll(selector) || !isFilter(selector))))
      return { rows, items: [] };
    const { IngestLedger } = await import("./ingest-ledger.ts");
    const ids = isFilter(selector) ? candidates : (candidates ?? [selector as string[]].flat());
    const open = await new IngestLedger(this.store).open(this.collection, ids && { ids });
    const items = open.filter(({ operation, details }) => {
      const { origin, fields } = (details as { input: QueuedFields }).input;
      if (operation !== "put" || (remove && origin !== PUSH_ORIGIN)) return false;
      if (!isFilter(selector)) return true;
      return !!fields && meets(fields, selector.filter, this.o.fields);
    });
    if (!remove) return { rows, items };
    // A document whose last write goes is gone, whatever the version before it held.
    const last = new Map(open.map(({ id, sequence }) => [id, sequence]));
    const listed = new Set(rows.map(({ path }) => path));
    const gone = items.filter(
      (item) => last.get(item.id) === item.sequence && !listed.has(item.id),
    );
    for await (const { held } of sourceBatches(this.store, this.collection, gone, ({ id }) => id))
      rows.push(...[...held.values()].filter(({ origin }) => origin === PUSH_ORIGIN));
    return { rows, items };
  }

  private async mutateDocuments(
    selector: RemoveSelector,
    fields?: Record<string, FieldValue>,
  ): Promise<{ changed: number; queued: number; job?: string }> {
    if (this.folderStore) {
      // A document is chosen as the index holds it, as its waiting save will make it, or both.
      // The indexed one is changed in this call's step. A waiting save is made with the patch,
      // and not at all once a removal has chosen it.
      const saves = await this.saves();
      const remove = !fields;
      const byFilter = isFilter(selector) && !isAll(selector);
      for (;;) {
        const { at, documents } = await saves.pending();
        const chosen: Chosen[] = [];
        let queued = 0;
        const indexed = new Set(
          (await this.selectDocuments(selector, remove)).map(({ path }) => path),
        );
        for (const id of indexed) {
          const pending = documents.get(id);
          if (!pending?.put && !pending?.patch)
            chosen.push({ id, ...(pending?.gone && { counted: true }) });
        }
        const named = isFilter(selector) ? undefined : new Set([selector as string[]].flat());
        for (const [id, pending] of documents) {
          if (pending.gone || (named && !isAll(selector) && !named.has(id))) continue;
          if (pending.put) {
            const { put, seq: over, origin } = pending;
            // A removal that is not of all leaves what another origin keeps.
            const waiting =
              !(remove && !isAll(selector) && origin !== PUSH_ORIGIN) &&
              (!byFilter || meets(put, selector.filter, this.o.fields));
            const held = indexed.has(id);
            if (!waiting && !held) continue;
            if (waiting) queued++;
            if (remove) chosen.push(waiting ? { id } : { id, over, part: "held" });
            else
              chosen.push({
                id,
                over,
                ...(!(waiting && held) && { part: held ? "held" : "waiting" }),
              });
            continue;
          }
          const held = await this.readGet({ id });
          if (!held) continue;
          const now = { ...held.fields, ...pending.patch } as Record<string, FieldValue>;
          if (byFilter && !meets(now, selector.filter, this.o.fields)) continue;
          if (remove && !isAll(selector) && !(await this.selectDocuments([id], true)).length)
            continue;
          chosen.push({ id });
        }
        if (!chosen.length) {
          await this.engine.assertNotElsewhere();
          return { changed: 0, queued: 0 };
        }
        const made = await saves.change(chosen, at, fields, remove && isAll(selector));
        if (made) return { ...made, queued };
      }
    }
    const lock = await this.engine.acquireWriter();
    try {
      const selected = await readForWrite(this.store, () => this.selectWrites(selector, !fields));
      const ids = [
        ...new Set([
          ...selected.rows.map(({ path }) => path),
          ...selected.items.map(({ id }) => id),
        ]),
      ];
      if (ids.length === 0) await this.engine.assertNotElsewhere();
      const { IngestLedger } = await import("./ingest-ledger.ts");
      let changed = 0;
      let queued = 0;
      for (let i = 0; i < ids.length; i += SOURCE_BATCH) {
        await publishCheckpoint(i, Math.min(i + SOURCE_BATCH, ids.length), async (from, end) => {
          const part = new Set(ids.slice(from, end));
          let rows = selected.rows.filter(({ path }) => part.has(path));
          let items = selected.items.filter(({ id }) => part.has(id));
          await writeBatch(this.store, async (recovered) => {
            // Another writer may have changed both the match and its source since preflight.
            if (recovered)
              ({ rows, items } = await this.selectWrites(selector, !fields, [...part]));
            if (rows.length && !fields) {
              const paths = rows.map((row) => row.path);
              await this.store.removePaths(this.collection, paths);
              await this.store.removeSources(this.collection, paths);
            } else if (rows.length && fields)
              await patchIndexed(this.store, this.collection, rows, fields, this.o.fields);
            // In the same batch: a job would bring back what only one of the two had changed.
            if (this.store instanceof LanceStore)
              await new IngestLedger(this.store).amend(items, fields);
          });
          changed += rows.length;
          queued += new Set(items.map(({ id }) => id)).size;
        });
      }
      if (queued) (await this.opened)?.stir();
      // A removal also withdraws a document a job has yet to index.
      if (!fields && isAll(selector)) queued += await this.supersedeAll();
      else if (!fields && !isFilter(selector))
        queued += await this.supersede([selector as string[]].flat());
      await this.upkeep(changed > 0, { removed: !fields && changed + queued > 0 });
      return { changed, queued };
    } finally {
      await lock.release();
    }
  }

  async outliers(req: OutliersRequest): Promise<OutliersResult> {
    return withDeadline(req, () =>
      this.shown(async () => {
        const r = await outliers([this.engine], req.ids, await this.storeTerms(req));
        return {
          members: r.members,
          ranking: r.ranking.map((m) => ({ id: m.id, distance: m.distance })),
        };
      }),
    );
  }

  async status(options?: StatusOptions): Promise<IndexStatus> {
    return withDeadline(options, () => this.shown(() => this.readStatus(options)));
  }

  private async readStatus(options?: StatusOptions): Promise<IndexStatus> {
    const engine = await this.engine.status();
    checkDeadline();
    // A first write observed by the engine must also be visible to the format lookup.
    const format = await this.format();
    checkDeadline();
    const recorded = engine.recordedEmbedder;
    const endpoint = engine.recordedEmbedders.find((r) => r.localEndpoint);
    // The decoders are the source's: it decodes, so the report describes what runs.
    const decoders = this.o.source?.decoders?.();
    const conversion = await this.o.source?.conversionStatus?.();
    checkDeadline();
    const retention: NonNullable<IndexStatus["retention"]> = [
      ...engine.recordedEmbedders.flatMap((r) =>
        r.retention === undefined
          ? []
          : [{ kind: "embedder" as const, id: r.id, retention: r.retention }],
      ),
      ...(conversion?.retention ?? []).map((r) => ({
        kind: "converter" as const,
        id: r.converter,
        retention: r.retention,
      })),
    ];
    const disk = await this.folderStore?.disk();
    const copy =
      this.folderStore?.copy?.status() ??
      (this.takingOver ? { writer: false, lacking: 0, publishing: true } : undefined);
    return {
      collection: this.collection,
      backend: "local",
      embedder: this.identity(),
      ...(format && { format }),
      ...(endpoint?.localEndpoint && {
        localEndpoint: { ...endpoint.localEndpoint, dimension: endpoint.dimension },
      }),
      recordedEmbedder:
        recorded === null
          ? null
          : { id: recorded.id, revision: recorded.revision, dimension: recorded.dimension },
      documents: engine.files,
      removal: await this.removal(),
      ...(disk?.low && { disk }),
      ...(copy && { copy }),
      builtFrom: engine.builtFrom,
      fresh: this.o.source === undefined ? await this.fresh() : engine.fresh,
      ...(engine.heardOtherwise && { heardOtherwise: engine.heardOtherwise }),
      ...(decoders !== undefined && { decoders }),
      ...(conversion !== undefined && { conversion }),
      ...(retention.length > 0 && { retention }),
      ...(options?.checkDrift === true && { drift: await checkDrift(this.store, this.spaces) }),
    };
  }

  async localPaths(ids: string[]): Promise<Record<string, string>> {
    if (this.o.source === undefined) return {};
    const wanted = new Set(ids);
    const out: Record<string, string> = {};
    for (const d of await this.o.source.list()) if (wanted.has(d.id)) out[d.id] = d.path;
    return out;
  }

  /** A write outside a job comes after everything jobs have yet to index for the same documents. */
  private async supersede(ids: string[]): Promise<number> {
    if (!(this.store instanceof LanceStore) || this.folderStore || !ids.length) return 0;
    const { IngestLedger } = await import("./ingest-ledger.ts");
    const queued = await new IngestLedger(this.store).supersede(this.collection, ids);
    (await this.opened)?.stir();
    return queued;
  }

  private async supersedeAll(): Promise<number> {
    if (!(this.store instanceof LanceStore) || this.folderStore) return 0;
    const { IngestLedger } = await import("./ingest-ledger.ts");
    const queued = await new IngestLedger(this.store).supersedeAll(this.collection);
    (await this.opened)?.stir();
    await this.store.clearBuiltFrom(this.collection);
    return queued;
  }

  /**
   * The index's ingest jobs, started once: unfinished ones continue at once. Only an index kept in
   * a folder or a bucket has them. Closing the index stops them where they can resume.
   */
  async jobs(
    options: Omit<JobOptions, "files" | "objects"> = {},
  ): Promise<IngestJobs | FolderSaves> {
    const jobs = await this.queue(options);
    jobs.start();
    return jobs;
  }

  async submit(request: IngestRequest): Promise<IngestJobStatus> {
    return (await this.jobs()).submit(request);
  }

  /** Reads a job without continuing any. */
  async job(id: string): Promise<IngestJobStatus> {
    return (await this.queue()).status(id);
  }

  async controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus> {
    return (await this.queue()).control(id, action);
  }

  /** @internal As `jobs`, without continuing any. */
  queue(options: Omit<JobOptions, "files" | "objects"> = {}): Promise<IngestJobs | FolderSaves> {
    this.opened ??= this.openJobs(options);
    this.opened.catch(() => {
      this.opened = undefined;
    });
    return this.opened;
  }
  private opened?: Promise<IngestJobs | FolderSaves>;

  private async openJobs(
    options: Omit<JobOptions, "files" | "objects">,
  ): Promise<IngestJobs | FolderSaves> {
    const { store } = this;
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    if (!(store instanceof LanceStore))
      throw invalid("Ingest jobs need an index kept in a folder or a bucket.");
    const host = this.jobHost(store);
    if (store.folder) return new (await import("./step.ts")).FolderSaves(host, options);
    const [{ IngestJobs }, { IngestObjects }, { localIngestFiles }] = await Promise.all([
      import("./ingest-jobs.ts"),
      import("./ingest-objects.ts"),
      import("./ingest-files.ts"),
    ]);
    const { bucket } = store;
    const objects = bucket && new IngestObjects(bucket.uri, bucket.options);
    const jobs = new IngestJobs(host, {
      ...options,
      ...(objects && { objects }),
      files: objects ?? localIngestFiles(store.dir),
    });
    return jobs;
  }

  /** The parts of this index its jobs and saves work with. */
  private jobHost(store: LanceStore): JobHost {
    const single = (request: SyncRequest) => {
      const docs = this.documents(request);
      return { docs, contents: new Map(request.documents.map((d) => [d.id, d.content])) };
    };
    return {
      store,
      collection: this.collection,
      spaces: this.spaces,
      fields: this.o.fields,
      ...(this.o.transcriber && { transcriber: this.o.transcriber }),
      ...(this.language !== undefined && { language: this.language }),
      bodyLimit: this.o.bodyLimit ?? DEFAULT_BODY_LIMIT,
      hosted: this.spaces.some((space) => hostedOf(space) !== undefined),
      writing: async (work) => {
        const lock = await this.engine.acquireWriter();
        try {
          return await readForWrite(store, work);
        } finally {
          await lock.release();
        }
      },
      assertSameEmbedder: () => this.engine.assertSameEmbedder(),
      startOver: (origin) => startOver(store, this.spaces, this.collection, origin),
      upkeep: async (done) => {
        if (!this.tendsLater(true) && done) await tended(store);
      },
      originOf: (request) => this.originOf(request),
      checkSync: (request) => {
        this.documents(request);
        this.checkVectors(request);
      },
      listing: (request, view) =>
        this.checkListing(request, this.documents(request), this.originOf(request), view),
      checkSent: async (request, stale, into) => {
        this.checkTranscriberNamed(request, stale);
        await this.requireVectors(stale, single(request).contents, new Map(), into);
      },
      loadSent: (request) => {
        const doc = single(request).docs[0]!;
        return { doc, loaded: this.sentContent(request.documents[0]!, true) };
      },
      cacheSent: (request, into) => this.cacheSent(request, single(request).docs, into),
      checkPut: (mediaType, { transcriber }) => {
        const t = this.o.transcriber;
        if (t && gated(t) && transcriber !== t.id && mediaType?.startsWith("audio/"))
          throw transcriberNotNamed(t, "put");
      },
      price: async (doc, loaded) =>
        this.priced(
          await this.pendingOf(
            { list: async () => [doc], load: async () => loaded },
            { stale: [doc], previous: new Map() },
          ),
        ).price,
    };
  }

  /** Stops the jobs after the document in progress. The next `jobs()` continues them. */
  async stopJobs(): Promise<void> {
    const { opened } = this;
    this.opened = undefined;
    await (await opened)?.stop();
  }

  /** Ends the jobs' step and a folder's upkeep in progress, then closes the store. */
  close(): void | Promise<void> {
    const { folderStore } = this;
    if (!this.opened && !folderStore?.tending && !folderStore?.copy) return this.engine.close();
    return (
      this.stopJobs()
        .then(() => folderStore?.idle())
        // What this program saved goes to the folder's copy before it ends, if the bucket answers.
        .then(async () => void (await folderStore?.copy?.reach()))
        .finally(() => this.engine.close())
    );
  }
}
