/**
 * The local backend of the index contract: the existing embedders and stores behind `Index`, the
 * write lock taken inside `sync`, so no caller coordinates writers. Rows of a collection are keyed
 * by document id: the engine's `path` for a document is its id.
 */
import { checkDeadline, type ReadOptions, withDeadline } from "./deadline.ts";
import { resolve } from "node:path";
import type {
  EmbedderIdentity,
  Example,
  FindQuery,
  FindResult,
  HeldViewsRequest,
  HeldViewsResult,
  Index,
  IndexDescription,
  PutDocument,
  PutOptions,
  PutResult,
  RemoveResult,
  SpaceDescription,
  StatusOptions,
} from "./contract.ts";
import type {
  IndexHit,
  DecoderStatus,
  IndexStatus,
  PendingResult,
  Price,
  RankRequest,
  RankResult,
  Signal,
  SignalName,
  SyncContent,
  SyncRequest,
  SyncResult,
} from "./contract.ts";
import { checkDrift } from "./canary.ts";
import { type CollectionInfo, listCollections } from "./collections.ts";
import { fromBase64, sourceDocument } from "./contract.ts";
import { type Embedder, type EmbedderInput, hostedOf, inputsOf } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { mediaSeconds } from "./hosted/media.ts";
import { pricesFor, priceOf, type Units } from "./hosted/prices.ts";
import {
  bestViewPerDocument,
  documentOf,
  fuseInputs,
  hitRow,
  type ExampleVector,
  outliers,
  poolFor,
  type QueryVectors,
  rankAcross,
  rankedLists,
  rankingsFor,
  SearchIndex,
  type SearchIndexOptions,
  startOver,
  storedVector,
} from "./find.ts";
import {
  assertNotHeldElsewhere,
  embedderKey,
  modalityOf,
  pendingWork,
  refreshTree,
  recordQueryTerms,
  staleDocuments,
  TEXT_VIEW,
  VECTOR_TAG,
} from "./indexer.ts";
import { acquireWriteLock } from "./lock.ts";
import { canonicalize, DEFAULT_BODY_LIMIT, readPut } from "./push.ts";
import { openStore, storeLocation, type StoreSpec } from "./open-store.ts";
import {
  DEFAULT_ORIGIN,
  documentText,
  type LoadedDocument,
  type LoadedView,
  PUSH_ORIGIN,
  sha256Hex,
  type Source,
  type SourceDocument,
  type ViewKind,
  viewKind,
} from "./source.ts";
import type { Fields, Hit, SourceRow, Store } from "./store.ts";
import { gated, type Transcriber, transcriberNotNamed } from "./transcriber.ts";
import { checkTerms, parseWhere } from "./where.ts";

export interface LocalIndexOptions {
  /** The backend's folder: it holds the write lock, and the LanceDB store unless `store` says otherwise. */
  dir: string;
  /** The collection's key, chosen by the caller; "default" when absent. */
  collection?: string;
  /** The image-text space: the first of the index's spaces. */
  embedder: Embedder;
  /** Further spaces, each its own embedder; ids are distinct. */
  spaces?: Embedder[];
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
  readOnly?: boolean;
  /** The most bytes a pushed document's body may have; 256 MiB when absent. */
  bodyLimit?: number;
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  platform?: SearchIndexOptions["platform"];
  importLance?: SearchIndexOptions["importLance"];
}

const isStore = (s: StoreSpec | Store): s is Store =>
  typeof (s as Store).query === "function" && typeof (s as Store).sources === "function";

const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

export class LocalIndex implements Index {
  readonly backend = "local";
  readonly collection: string;
  private readonly o: LocalIndexOptions;
  private readonly store: Store;
  private readonly root: string | Store;
  private readonly spaces: Embedder[];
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
        return source.load(original);
      },
      ...(source?.head && { head: () => source.head!() }),
      ...(source?.changedSince && { changedSince: (c: string) => source.changedSince!(c) }),
      ...(source?.clean && { clean: () => source.clean!() }),
    };
    this.wrapped = wrapped;
  }
  private readonly wrapped: Source;

  sharesStore(other: Index): boolean {
    return other instanceof LocalIndex && this.root === other.root;
  }

  static async open(o: LocalIndexOptions): Promise<LocalIndex> {
    const spec = o.store ?? { dir: o.dir };
    const store = isStore(spec)
      ? spec
      : await openStore(spec, {
          embedder: o.embedder,
          ...(o.spaces && { spaces: o.spaces }),
          fields: o.fields,
          platform: o.platform,
          importLance: o.importLance,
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
    return index;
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

  async ready(): Promise<boolean> {
    return (
      this.spaces.every((space) => space.ready?.() ?? true) &&
      ((await this.store.ready?.()) ?? true)
    );
  }

  collections(options?: ReadOptions): Promise<CollectionInfo[]> {
    return listCollections(this.store, options);
  }

  async describe(options?: ReadOptions): Promise<IndexDescription> {
    return withDeadline(options, () => this.readDescribe());
  }

  private async readDescribe(): Promise<IndexDescription> {
    const spaces: SpaceDescription[] = this.spaces.map((e) => {
      const hosted = hostedOf(e);
      return {
        ...this.identity(e),
        inputs: inputsOf(e),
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

  private async heldElsewhere(docs: SourceDocument[], origin: string): Promise<void> {
    assertNotHeldElsewhere(await this.store.sources(this.collection), docs, origin);
  }

  private async knownOf(origin: string): Promise<Map<string, SourceRow>> {
    return new Map(
      (await this.store.sources(this.collection))
        .filter((s) => s.origin === origin)
        .map((s) => [s.path, s]),
    );
  }

  private pushed(req: SyncRequest, docs: SourceDocument[], withImages: boolean): Source {
    const content = new Map(req.documents.map((d) => [d.id, d.content]));
    return {
      origin: this.originOf(req),
      list: async () => docs,
      head: async () => req.head ?? "",
      load: async (doc): Promise<LoadedDocument> => {
        const c = content.get(doc.id);
        if (c === undefined) throw invalid(`No content was sent for "${doc.id}".`, { id: doc.id });
        return {
          bytes: new Uint8Array(),
          sha256: c.sha256,
          views: c.views.map((v): LoadedView => {
            const kind = modalityOf(v.kind);
            const view: LoadedView = { view: v.view, sha256: v.sha256 };
            if (v.kind !== undefined) view.kind = v.kind;
            if (v.anchor !== undefined) view.anchor = v.anchor;
            if (v.pixels !== undefined) view.pixels = v.pixels;
            if (v.seconds !== undefined) view.seconds = v.seconds;
            else if ((kind === "audio" || kind === "video") && v[kind] !== undefined) {
              const seconds = mediaSeconds(fromBase64(v[kind]));
              if (seconds !== undefined) view.seconds = seconds;
            }
            if (kind === "text") view.text = v.text ?? "";
            else {
              const bytes =
                withImages && v[kind] !== undefined ? fromBase64(v[kind]) : new Uint8Array();
              view[kind] = bytes;
            }
            return view;
          }),
        };
      },
    };
  }

  async sync(req: SyncRequest): Promise<SyncResult> {
    if (this.o.readOnly) {
      throw invalid("This index is read-only and never writes.");
    }
    const docs = this.documents(req);
    const origin = this.originOf(req);
    this.checkVectors(req);
    if (!req.rebuild) await this.engine.assertSameEmbedder();
    const lock = await acquireWriteLock(this.o.dir, { timeoutMs: this.o.lockTimeoutMs });
    try {
      await this.heldElsewhere(docs, origin);
      await this.checkTranscriberNamed(req, docs);
      if (req.rebuild) await startOver(this.store, this.spaces, this.collection, origin);
      await this.cacheSent(req, docs);
      const known = await this.knownOf(origin);
      const stale = staleDocuments(known, docs, this.o.fields);
      const contents = new Map(req.documents.map((d) => [d.id, d.content]));
      const needed = stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
      await this.requireVectors(stale, contents, known);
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
        skip: new Set(needed),
        recordBuiltFrom: needed.length === 0,
      });
      if (needed.length === 0) {
        await this.store.recordBuiltFrom(this.collection, {
          head: req.head ?? "",
          at: new Date().toISOString(),
        });
      }
      if (stats.written + stats.removed > 0) await this.store.optimize();
      return {
        needed,
        written: stats.written,
        removed: stats.removed,
        embeddedImages: stats.embeddedImages,
        embeddedTexts: stats.embeddedTexts,
        embeddedAudio: stats.embeddedAudio,
        embeddedVideo: stats.embeddedVideo,
        transcribedSeconds: stats.transcribedSeconds,
      };
    } finally {
      await lock.release();
    }
  }

  /**
   * Refuses, before anything is written, a sync that would run a gated transcriber it did not
   * name: one whose stale documents send audio. (`syncSource` asks `pending()` before its first,
   * content-less request.)
   */
  private async checkTranscriberNamed(req: SyncRequest, docs: SourceDocument[]): Promise<void> {
    const t = this.o.transcriber;
    if (t === undefined || !gated(t) || req.transcriber === t.id) return;
    const known = req.rebuild
      ? new Map<string, SourceRow>()
      : await this.knownOf(this.originOf(req));
    const contents = new Map(req.documents.map((d) => [d.id, d.content]));
    // A document with its own transcript views is never transcribed, so is not audible.
    const audible = staleDocuments(known, docs, this.o.fields).some((d) => {
      const views = contents.get(d.id)?.views ?? [];
      return (
        !views.some((v) => v.kind === "transcript") &&
        views.some((v) => v.kind === "audio" && (v.audio ?? "").length > 0)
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

  private async cacheSent(req: SyncRequest, docs: SourceDocument[]): Promise<void> {
    const byId = new Map(docs.map((d) => [d.id, d]));
    const rows = new Map<string, { sha256: string; view: string; vec: Float32Array }[]>();
    const add = (space: string, sha256: string, view: string, vec: number[]) => {
      const e = this.spaces.find((x) => x.id === space);
      if (e === undefined) return;
      const key = embedderKey(e);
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
        add(space, sha256Hex(documentText(doc, this.o.fields)), TEXT_VIEW, vec);
      }
    }
    for (const [key, vectors] of rows) await this.store.cacheVectors(key, vectors);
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
        embedderKey(space),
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
  ): Promise<void> {
    for (const d of stale) {
      const c = contents.get(d.id);
      if (c === undefined) continue;
      const was = known.get(d.path);
      if (was?.sha256 === c.sha256) continue;
      for (const v of c.views) {
        const modality = modalityOf(v.kind);
        if (modality === "text" || v[modality] !== undefined) continue;
        for (const space of this.spaces.filter((e) => inputsOf(e).includes(modality))) {
          const [hit] = await this.store.cachedVectors(embedderKey(space), [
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
    await this.heldElsewhere(docs, origin);
    checkDeadline();
    const known = req.rebuild ? new Map<string, SourceRow>() : await this.knownOf(origin);
    const stale = staleDocuments(known, docs, this.o.fields);
    const contents = new Map(req.documents.map((d) => [d.id, d.content]));
    const needed = stale.filter((d) => contents.get(d.id) === undefined).map((d) => d.id);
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
        transcribeSeconds: 0,
        fingerprint: "",
      };
    }
    checkDeadline();
    const work = await pendingWork({
      store: this.store,
      embedders: this.spaces,
      ...(this.o.transcriber && { transcriber: this.o.transcriber }),
      source: this.pushed(req, docs, false),
      fields: this.o.fields,
      tree: this.collection,
      ...(req.rebuild !== undefined && { rebuild: req.rebuild }),
      measure: (e) => {
        if (!hostedOf(e)) return undefined;
        const count = (e as { countTokens?: (text: string) => number }).countTokens;
        return count ? { tokens: count } : {};
      },
    });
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
    return { needed: [], ...work, spaces, price };
  }

  private async fresh(): Promise<boolean> {
    if (this.o.source === undefined) {
      return (await this.store.builtFrom(this.collection)) !== undefined;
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

  /** A stored vector in one space of media by content hash: the vector cache, then the rows holding it. */
  private async storedByHash(
    space: Embedder,
    modality: "image" | "audio",
    bytes: Uint8Array,
  ): Promise<Float32Array | null> {
    const sha256 = sha256Hex(bytes);
    const [cached] = await this.store.cachedVectors(embedderKey(space), [
      { sha256, view: VECTOR_TAG[modality] },
    ]);
    if (cached) return cached.vec;
    checkDeadline();
    const found = await this.store.query({
      filter: [
        { field: "tree", op: "=", value: this.collection },
        { field: "sha256", op: "=", value: sha256 },
      ],
      limit: 1000,
    });
    return (
      storedVector(
        found.filter((h) => h.row.viewKind === modality),
        space.id,
      ) ?? null
    );
  }

  /** The vector of an example in one space, or null when the space has none for it. */
  private async vectorIn(
    ex: Example,
    space: Embedder,
    embedQuery = false,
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
      if (space.paid === true && !embedQuery) return this.storedByHash(space, modality, bytes);
      const embed = modality === "image" ? space.embedImages : space.embedAudio;
      if (embed !== undefined) await this.recordQueryTerms([space]);
      checkDeadline();
      return ((await embed?.call(space, [bytes])) ?? [])[0] ?? null;
    }
    const field = "id" in ex ? "id" : "uri";
    const value = "id" in ex ? ex.id : ex.uri;
    checkDeadline();
    const found = await this.store.query({
      filter: [
        { field: "tree", op: "=", value: this.collection },
        { field, op: "=", value },
      ],
      limit: 1000,
    });
    return storedVector(found, space.id) ?? null;
  }

  /** The record widened before `embedding` sends a query under "provider-terms" (see `recordQueryTerms`). */
  private recordQueryTerms(embedding: Embedder[]): Promise<void> {
    return recordQueryTerms(this.store, this.spaces, embedding, {
      readOnly: this.o.readOnly === true,
      lock: () => acquireWriteLock(this.o.dir, { timeoutMs: this.o.lockTimeoutMs }),
    });
  }

  async exampleVector(
    ex: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean },
  ): Promise<number[] | null> {
    return withDeadline(options, async () => {
      const vec = await this.vectorIn(ex, this.spaceNamed(space), options?.embedQuery === true);
      return vec === null ? null : Array.from(vec);
    });
  }

  /** The vectors an example ranks by, one per space that has one; none at all is a refusal. */
  private async exampleVectors(
    ex: Example,
    position: number,
    embedQuery: boolean,
  ): Promise<ExampleVector[]> {
    const spaces = "vector" in ex ? [this.spaceNamed(ex.space)] : this.spaces;
    const out: ExampleVector[] = [];
    for (const space of spaces) {
      checkDeadline();
      const value = await this.vectorIn(ex, space, embedQuery);
      if (value !== null) out.push({ space: space.id, value, example: position });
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

  async find(q: FindQuery): Promise<FindResult> {
    return withDeadline(q, () => this.readFind(q));
  }

  private async readFind(q: FindQuery): Promise<FindResult> {
    const fields = this.o.fields;
    const terms = [
      ...(q.where === undefined ? [] : parseWhere(q.where, fields)),
      ...checkTerms(q.filter ?? [], fields),
      { field: "tree", op: "=" as const, value: this.collection },
    ];
    const examples = q.like === undefined ? [] : [q.like].flat();
    const limit = q.limit ?? 20;
    await this.engine.assertSameEmbedder({ sameTablesOnly: true });
    checkDeadline();
    const fresh = await this.fresh();
    checkDeadline();
    const builtFrom = (await this.store.builtFrom(this.collection)) ?? null;

    checkDeadline();
    const words = q.words?.trim() ?? "";
    const vectors: QueryVectors = {};
    if (words !== "") {
      const free = this.spaces.filter((e) => e.paid !== true || q.embedQuery === true);
      await this.recordQueryTerms(free);
      checkDeadline();
      const embedded = await Promise.all(free.map((e) => e.embedTexts([words])));
      if (free.length > 0) {
        vectors.words = Object.fromEntries(free.map((e, i) => [e.id, embedded[i]?.[0]])) as Record<
          string,
          Float32Array
        >;
      }
    }
    checkDeadline();
    if (examples.length > 0) {
      vectors.examples = (
        await Promise.all(
          examples.map((ex, i) =>
            this.exampleVectors(ex, q.merge?.examples[i] ?? i, q.embedQuery === true),
          ),
        )
      ).flat();
    }

    checkDeadline();
    const candidateLimit = Math.min(q.merge?.limit ?? limit, limit);
    const rankings = rankingsFor(this.spaces, words, vectors, poolFor(candidateLimit));
    const asked = [{ store: this.store, filter: terms }];
    let ranked: Hit[];
    const signals = new Map<string, Signal[]>();
    if (rankings.length === 0) {
      const rows = await rankAcross(asked, { limit }, {}, fields, this.spaces);
      ranked = bestViewPerDocument(rows).map((h) => ({ row: h.row, score: 0 }));
    } else {
      const lists = await rankedLists(asked, rankings, fields);
      ranked = fuseInputs(lists, rankings);
      lists.forEach((list, li) => {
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
    const top = await Promise.all(
      bestViewPerDocument(ranked)
        .slice(0, limit)
        .map(async (h) => ({ row: await hitRow([this.store], h.row), score: h.score })),
    );
    const hits = top.map(({ row, score }, i): IndexHit => {
      const hit: IndexHit = {
        collection: this.collection,
        id: row.id,
        uri: row.uri,
        rank: i + 1,
        score,
        view: row.view,
        media: row.viewKind,
        fields: { ...row.fields },
        provenance: row.provenance ?? { origin: DEFAULT_ORIGIN },
        signals: signals.get(documentOf({ row, score })) ?? [],
      };
      if (row.anchor !== undefined) hit.anchor = row.anchor;
      if (row.text !== undefined) hit.text = row.text;
      if (row.metadata !== undefined) hit.metadata = row.metadata;
      return hit;
    });
    return {
      hits,
      fresh,
      indexes: [{ collection: this.collection, backend: "local", fresh, builtFrom }],
    };
  }

  async put(documents: PutDocument | PutDocument[], options: PutOptions = {}): Promise<PutResult> {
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
    for (const d of given) {
      const read = await readPut(d, limit);
      const { source, loaded } = canonicalize(
        read.doc,
        this.o.fields,
        options,
        limit,
        read.sourcePath,
      );
      docs.push(source);
      canonical.set(source.id, loaded);
    }
    await this.engine.assertSameEmbedder();
    const lock = await acquireWriteLock(this.o.dir, { timeoutMs: this.o.lockTimeoutMs });
    try {
      await this.heldElsewhere(docs, PUSH_ORIGIN);
      const all = await this.store.sources(this.collection);
      const stale = new Set(
        staleDocuments(
          new Map(all.filter((s) => s.origin === PUSH_ORIGIN).map((s) => [s.path, s])),
          docs,
          this.o.fields,
        ).map((d) => d.id),
      );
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
        skip: new Set(all.map((s) => s.path).filter((p) => !seen.has(p))),
        recordBuiltFrom: false,
      });
      if (stats.written > 0) await this.store.optimize();
      return {
        written: docs.filter((d) => stale.has(d.id)).map((d) => d.id),
        unchanged: docs.filter((d) => !stale.has(d.id)).map((d) => d.id),
        embeddedImages: stats.embeddedImages,
        embeddedTexts: stats.embeddedTexts,
        embeddedAudio: stats.embeddedAudio,
        transcribedSeconds: stats.transcribedSeconds,
      };
    } finally {
      await lock.release();
    }
  }

  async remove(ids: string | string[]): Promise<RemoveResult> {
    if (this.o.readOnly) throw invalid("This index is read-only and never writes.");
    const wanted = [...new Set([ids].flat())];
    const lock = await acquireWriteLock(this.o.dir, { timeoutMs: this.o.lockTimeoutMs });
    try {
      const held = new Map((await this.store.sources(this.collection)).map((s) => [s.path, s]));
      const doomed: string[] = [];
      for (const id of wanted) {
        const row = held.get(id);
        if (row === undefined) continue;
        if (row.origin !== PUSH_ORIGIN) {
          throw invalid(`Document "${id}" is held by origin "${row.origin}".`, {
            id,
            origin: row.origin,
          });
        }
        doomed.push(id);
      }
      if (doomed.length > 0) {
        await this.store.removePaths(this.collection, doomed);
        await this.store.removeSources(this.collection, doomed);
        await this.store.optimize();
      }
      return { removed: doomed.length };
    } finally {
      await lock.release();
    }
  }

  async rank(req: RankRequest): Promise<RankResult> {
    return withDeadline(req, async () => {
      const r = await outliers([this.engine], req.ids);
      return {
        members: r.members,
        ranking: r.ranking.map((m) => ({ id: m.id, distance: m.distance })),
      };
    });
  }

  async status(options?: StatusOptions): Promise<IndexStatus> {
    return withDeadline(options, () => this.readStatus(options));
  }

  private async readStatus(options?: StatusOptions): Promise<IndexStatus> {
    const engine = await this.engine.status();
    checkDeadline();
    const recorded = engine.recordedEmbedder;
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
    return {
      collection: this.collection,
      backend: "local",
      embedder: this.identity(),
      recordedEmbedder:
        recorded === null
          ? null
          : { id: recorded.id, revision: recorded.revision, dimension: recorded.dimension },
      documents: engine.files,
      builtFrom: engine.builtFrom,
      fresh: this.o.source === undefined ? engine.builtFrom !== null : engine.fresh,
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

  close(): void {
    this.engine.close();
  }
}
