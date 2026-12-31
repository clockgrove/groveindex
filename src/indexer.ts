/**
 * Freshness: stat the tree's indexable documents, compare them with `sources`, hash only
 * changed media, take vectors from the cache, embed only unseen content, and drop rows for
 * documents that are gone. The caller holds the write lock.
 */
import { setImmediate } from "node:timers/promises";
import { checkDeadline, outside, publishChanges, readOptions } from "./deadline.ts";
import { reading, viewSamples } from "./media.ts";
import { unknownLanguage } from "./speech.ts";
import { plainDocument, wrapMarkdown } from "./canonical.ts";
import { GroveIndexError } from "./errors.ts";
import { isHosted, pendingCanary, storeCanaries } from "./canary.ts";
import {
  type Embedder,
  type EmbedderInput,
  cacheKey,
  embedderKey,
  hostedOf,
  indexedInputs,
  passageModelOf,
  type JobSegment,
} from "./embedder.ts";
import { passageInput, passages, type PassageModel } from "./passages.ts";
import { imagePixels, mediaSeconds } from "./hosted/media.ts";
import {
  type Anchor,
  checkDocument,
  documentMeta,
  documentInput,
  contentHash,
  documentText,
  keptVersion,
  problemOf,
  viewInput,
  type LoadedView,
  originOf,
  sha256Hex,
  type Source,
  type SourceDocument,
  type ViewKind,
  viewBytes,
  viewKind,
  viewSha256,
  type UnreadDocument,
  unreadable,
} from "./source.ts";
import { readForWrite, tended, writeBatch } from "./store.ts";
import { embedding, operation } from "./telemetry.ts";
import type {
  CachedVector,
  EmbedderRecord,
  Fields,
  JobRecord,
  Row,
  SourceRow,
  LoadHashes,
  Store,
} from "./store.ts";
import {
  type AudioSamples,
  gated,
  heardMark,
  heardOtherwise,
  hearing,
  type Transcriber,
  transcriberNotNamed,
} from "./transcriber.ts";

/** The `view` under which a text's vector is cached, and the key suffix of a document's own text row. */
export const TEXT_VIEW = "#text";

/**
 * Whether a row is a document's own text beside its views. It is keyed apart, but named after
 * the document's first view, so a hit it ranks answers at a view the source loaded.
 */
export const isDocumentTextRow = (r: Pick<Row, "key" | "tree" | "path">): boolean =>
  r.key === rowKey(r.tree, r.path, TEXT_VIEW);

/** Escapes the characters a row key separates its parts with, so a source's names never collide with them. */
const keyPart = (s: string): string =>
  s.replace(/[%:#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A row's key: its tree, path and view part. Tree and path are escaped; `view` is a part already
 * built from escaped names, so a synthetic row's `#` suffix never equals a source view's name.
 */
export const rowKey = (tree: string, path: string, view: string): string =>
  `${keyPart(tree)}:${keyPart(path)}#${view}`;

/** The key of a view that a source loaded, by the name its rows have. */
export const viewKey = ({ tree, path, view }: Pick<Row, "tree" | "path" | "view">): string =>
  rowKey(tree, path, keyPart(view));
/** The `view` under which an audio clip's vector is cached. */
export const AUDIO_VIEW = "#audio";
/** The `view` under which a video clip's vector is cached. */
export const VIDEO_VIEW = "#video";
const BATCH = 64;

export interface RefreshStats {
  /** Documents whose rows were written: added, changed, or with changed fields. */
  written: number;
  removed: number;
  /** Content the embedders were asked for, summed over spaces. */
  embeddedImages: number;
  embeddedTexts: number;
  embeddedAudio: number;
  embeddedVideo: number;
  /** Seconds of audio the transcriber was given. */
  transcribedS: number;
}

export interface RefreshOptions {
  /** Prepare searchable rows and hand their inputs to the vector pass. */
  deferVectors?: Piece[];
  secrets?: import("./remove-secrets.ts").SecretRemoval;
  store: Store;
  /** The spaces, one embedder each; the first is the image-text space. */
  embedders: Embedder[];
  transcriber?: Transcriber;
  /** Whether the caller named the transcriber, which a paid or off-machine one needs to run. */
  transcriberNamed?: boolean;
  /** The collection's speech language; detected per document when absent. */
  language?: string;
  source: Source;
  fields: Fields;
  tree: string;
  onProgress?: (done: number, total: number) => void;
  /** Paths neither removed nor refreshed: their rows and sources stay as they are. */
  skip?: ReadonlySet<string>;
  /** Freshness and ownership checked under the write lock. */
  changes?: Changes;
  /** The document is one span of a longer one, whose pages are counted when it is refreshed whole. */
  span?: boolean;
  /** A partial update leaves unlisted documents alone. */
  partial?: boolean;
  /** Collects documents holding an image or speech that cannot be read; without it, one stops the refresh. */
  unread?: UnreadDocument[];
  /** Where what was read only in part goes when `unread` is absent. */
  partly?: (document: UnreadDocument, warning: string) => void;
  /** Explicit indexing and sync record the head even when the documents are unchanged. */
  recordHead?: boolean;
  /** Given what each request to a hosted model was answered, by cache key, before the next one. */
  kept?: (embedder: string, vectors: CachedVector[]) => Promise<void>;
}

// Listing can check the first digest alone. A version change lets us compare loaded context too.
export function metaSuffix(views: LoadedView[], o: Listening): string {
  const labels = views.flatMap((v) => (v.context === undefined ? [] : [[v.view, v.context]]));
  const context = labels.length ? `:${sha256Hex(JSON.stringify(labels))}` : "";
  const recording = transcriptionAudio(views, "metadata").length > 0;
  return recording ? context + heardMark(heardBy(o)) : context;
}

/** The transcriber an index hears recordings with, and the language it is given. */
interface Listening {
  transcriber?: Transcriber | undefined;
  language?: string | undefined;
}

export const heardBy = (o: Listening): string | undefined =>
  o.transcriber && hearing(o.transcriber, o.language);

export const embedderRecord = (e: Embedder): EmbedderRecord => ({
  id: e.id,
  revision: e.revision,
  dimension: e.dimension,
  ...(e.localEndpoint && { localEndpoint: e.localEndpoint }),
  ...(hostedOf(e) ? { retention: hostedOf(e)?.retention } : {}),
});

export { embedderKey } from "./embedder.ts";
import { modalityOf } from "./portable.ts";
import { keepingAnswers } from "./hosted/answers.ts";

export { modalityOf };
/** The `view` an input's vector is cached under. Every reader and writer of the vector cache keys by it. */
export const VECTOR_TAG: Record<EmbedderInput, string> = {
  image: "",
  audio: AUDIO_VIEW,
  video: VIDEO_VIEW,
  text: TEXT_VIEW,
};

/**
 * The records to store when the recorded embedders are the current ones (same id@revision set) and
 * a term differs: a space made under "provider-terms" stays so, else the current terms. Undefined
 * when the sets differ or nothing changes.
 */
export function widenedRecords(
  recorded: EmbedderRecord[],
  current: EmbedderRecord[],
): EmbedderRecord[] | undefined {
  const label = (r: EmbedderRecord) => `${r.id}@${r.revision}`;
  const now = new Map(current.map((r) => [label(r), r]));
  if (recorded.length !== current.length || recorded.some((r) => !now.has(label(r)))) {
    return undefined;
  }
  let changed = false;
  const widened = recorded.map((r) => {
    const c = now.get(label(r)) as EmbedderRecord;
    const retention = r.retention === "provider-terms" ? "provider-terms" : c.retention;
    if (retention === r.retention) return r;
    changed = true;
    const { retention: _dropped, ...rest } = r;
    return retention === undefined ? rest : { ...rest, retention };
  });
  return changed ? widened : undefined;
}

/** Which of `embedding` would need the record widened (a write) before they send a query. */
export async function spacesNeedingTerms(store: Store, embedding: Embedder[]): Promise<Embedder[]> {
  const retaining = embedding.filter((e) => hostedOf(e)?.retention === "provider-terms");
  if (retaining.length === 0) return [];
  const recorded = await store.embedders();
  if (recorded.length === 0) return retaining;
  const label = (r: { id: string; revision: string }) => `${r.id}@${r.revision}`;
  const done = new Map(recorded.map((r) => [label(r), r.retention === "provider-terms"]));
  return retaining.filter((e) => done.get(label(e)) === false);
}

/**
 * Before hosted spaces embed a query: the record widened to "provider-terms" for each of `embedding`
 * under those terms, as an indexing run that sent data under them widens it (with no record yet,
 * every space of `all` is recorded). The write takes the store’s writer slot; a read-only index
 * cannot write it, so it refuses such a query as `invalid_input` before anything is sent.
 */
export async function recordQueryTerms(
  store: Store,
  all: Embedder[],
  embedding: Embedder[],
  write: { readOnly?: boolean; lock: () => Promise<{ release(): Promise<void> }> },
): Promise<void> {
  const label = (r: { id: string; revision: string }) => `${r.id}@${r.revision}`;
  const retaining = embedding.filter((e) => hostedOf(e)?.retention === "provider-terms");
  if (retaining.length === 0) return;
  const keys = new Set(retaining.map(label));
  const next = (recorded: EmbedderRecord[]): EmbedderRecord[] | undefined => {
    if (recorded.length === 0) return all.map(embedderRecord);
    let changed = false;
    const out = recorded.map((r) => {
      if (!keys.has(label(r)) || r.retention === "provider-terms") return r;
      changed = true;
      return { ...r, retention: "provider-terms" as const };
    });
    return changed ? out : undefined;
  };
  if (next(await store.embedders()) === undefined) return;
  if (write.readOnly === true) {
    throw new GroveIndexError(
      "invalid_input",
      'A read-only index cannot record that a query was sent under retention "provider-terms".',
      {
        hint: "Open it without readOnly to embed the query.",
        details: { spaces: retaining.map((e) => e.id) },
      },
    );
  }
  const lock = await write.lock();
  try {
    await writeBatch(store, async () => {
      const records = next(await store.embedders());
      if (records !== undefined) await store.recordEmbedders(records);
    });
  } finally {
    await lock.release();
  }
}

/**
 * Hashes `pendingWork` took, for `refreshTree` to reuse in the same paid run. Scoped to the store
 * and the source object, so neither another index nor another request's content can answer for
 * this one; within that, keyed by the version the index already trusts, so a changed file misses.
 * Each tree's entries are replaced by its next `pendingWork` and deleted as `refreshTree` consumes them.
 */
function memoFor(store: Store, source: Source): Map<string, LoadHashes> {
  const bySource = store.pendingHashes;
  if (!bySource) return new Map();
  let m = bySource.get(source);
  if (!m) bySource.set(source, (m = new Map()));
  return m;
}
const hashKey = (tree: string, item: SourceDocument) => `${tree}\0${item.path}\0${item.version}`;

export const vecKey = (sha256: string, view: string) => `${sha256}\0${view}`;

/** One row to write: a view, a transcript segment or the document's text, with what its vectors are made of. */
export interface Piece {
  view: string;
  /** The row key's view part: the escaped source view, with a `#` suffix on a synthetic row. */
  keyView: string;
  kind: ViewKind;
  anchor?: Anchor;
  modality: EmbedderInput;
  /** The hash its vectors are cached under. */
  sha256: string;
  /** What is embedded: bytes for an image or audio, a string for text; none when the view carries none. */
  content?: Uint8Array | string;
  /** Reads the bytes, for a view that holds none. */
  read?: () => Promise<Uint8Array | undefined>;
  context?: string;
  passage?: { sha256: string; content: string };
  /** Original passage text. */
  text: string;
  /** Whether `text` is Markdown, whose plain text is `content`. */
  markdown?: true;
  /** An image's width times height, as the view says. */
  pixels?: number;
  /** An audio or video view's length in seconds, as the view says. */
  seconds?: number;
}

/** With `counting`, a media view without bytes still counts as content to embed. */
function piecesOf(
  views: LoadedView[],
  item: SourceDocument,
  fields: Fields,
  model: PassageModel | undefined,
  counting = false,
): Piece[] {
  const anchored =
    model && item.textInViews && views.some((v) => modalityOf(viewKind(v)) === "text");
  const text = anchored ? "" : documentText(item, fields);
  const pieces: Piece[] = views.map((v) => {
    const kind = viewKind(v);
    const modality = modalityOf(kind);
    return {
      view: v.view,
      keyView: keyPart(v.view),
      context: v.context,
      kind,
      ...(v.anchor && { anchor: v.anchor }),
      modality,
      sha256: viewSha256(v),
      content:
        modality === "text"
          ? (viewInput(v) ?? "")
          : ((modality === "image" ? v.image : modality === "audio" ? v.audio : v.video) ??
            (counting ? new Uint8Array() : undefined)),
      ...(v.read && { read: () => viewBytes(v) }),
      text: modality === "text" ? (v.text ?? "") : text,
      ...(modality === "text" && v.plain !== undefined && { markdown: true }),
      ...(v.pixels !== undefined && { pixels: v.pixels }),
      ...(v.seconds !== undefined && { seconds: v.seconds }),
    };
  });
  if (anchored) return pieces;
  const input = documentInput(item, fields, views);
  pieces.push({
    view: views[0]?.view ?? "",
    // A document without views has only this row, keyed by the empty view.
    keyView: views.length > 0 ? TEXT_VIEW : "",
    context: "",
    kind: "text",
    modality: "text",
    sha256: sha256Hex(input),
    content: input,
    text,
  });
  return pieces;
}

/** Pending and freshness see metadata alone. A run also needs a way to read the audio. */
export function transcriptionAudio<
  T extends { kind?: ViewKind; audio?: Uint8Array | string; read?: LoadedView["read"] },
>(views: T[], mode: "metadata" | "run"): T[] {
  if (views.some((v) => v.kind === "transcript")) return [];
  return views.filter(
    (v) => v.kind === "audio" && (mode === "metadata" || v.read || v.audio?.length),
  );
}

const startOf = (a: Anchor | undefined): number => (a && "startS" in a ? a.startS : 0);
const secondsOf = (a: Anchor | undefined): number | undefined =>
  a && "startS" in a ? a.endS - a.startS : undefined;

export interface Wanted {
  sha256: string;
  view: string;
  modality: EmbedderInput;
  /** With neither this nor `reads`, as for a view that names only its hash, its vector comes from the cache or not at all. */
  content?: Uint8Array | string;
  /** Reads the bytes from each view that has them, for the next to be tried where one fails. */
  reads?: (() => Promise<Uint8Array | undefined>)[];
  /** The view's length in seconds, for audio or video with a time anchor. */
  seconds?: number;
  pixels?: number;
}

/** The distinct content one space embeds or reads from its cache for these pieces, by cache key. */
export function wantedBy(
  space: Embedder,
  spaces: Embedder[],
  pieces: Piece[],
  skip?: (space: Embedder, piece: Piece) => boolean,
): Map<string, Wanted> {
  const takes = indexedInputs(space, spaces);
  const out = new Map<string, Wanted>();
  for (const p of pieces) {
    checkDeadline();
    if (!takes.includes(p.modality) || skip?.(space, p)) continue;
    const view = VECTOR_TAG[p.modality];
    const { sha256, content } = space.passageModel && p.passage ? p.passage : p;
    const key = vecKey(sha256, view);
    const known = out.get(key);
    if (known && content === undefined) {
      if (p.read && known.content === undefined) (known.reads ??= []).push(p.read);
      continue;
    }
    // What was measured of the bytes stands before what their anchor says.
    const seconds = p.seconds ?? secondsOf(p.anchor);
    out.set(key, {
      sha256,
      view,
      modality: p.modality,
      ...(content !== undefined && { content }),
      ...(p.read && { reads: [p.read] }),
      ...(seconds !== undefined && { seconds }),
      ...(p.pixels !== undefined && { pixels: p.pixels }),
    });
  }
  return out;
}

/** What the cache lacks for each space: its wanted content by key, without what `skip` says it has. */
export async function missingBy(
  store: Store,
  tree: string,
  spaces: Embedder[],
  pieces: Piece[],
  skip?: (space: Embedder, piece: Piece) => boolean,
): Promise<
  {
    space: Embedder;
    wanted: Map<string, Wanted>;
    cached: Map<string, Float32Array>;
    segmented: Map<string, JobSegment[]>;
    /** Content with a recorded job still running: already sent, so a sync only polls it. */
    submitted: Set<string>;
  }[]
> {
  return Promise.all(
    spaces.map(async (space) => {
      checkDeadline();
      const wanted = wantedBy(space, spaces, pieces, skip);
      const cached = new Map<string, Float32Array>();
      const segmented = new Map<string, JobSegment[]>();
      const submitted = new Set<string>();
      const ek = cacheKey(tree, space);
      if (wanted.size > 0) {
        checkDeadline();
        for (const c of await store.cachedVectors(ek, [...wanted.values()])) {
          checkDeadline();
          cached.set(vecKey(c.sha256, c.view), c.vec);
        }
      }
      const jobs = space.jobs;
      const asked = jobs
        ? [...wanted.entries()].filter(
            ([k, w]) => jobs.inputs.includes(w.modality) && !cached.has(k),
          )
        : [];
      if (jobs && asked.length > 0) {
        checkDeadline();
        const records = await store.jobs(
          ek,
          asked.map(([, w]) => w),
        );
        const wantedViews: { sha256: string; view: string }[] = [];
        for (const r of records) {
          checkDeadline();
          r.segments?.forEach((_, i) =>
            wantedViews.push({ sha256: r.sha256, view: `${r.view}#s${i}` }),
          );
        }
        const vectors = new Map<string, Float32Array>();
        if (wantedViews.length > 0) {
          checkDeadline();
          for (const c of await store.cachedVectors(ek, wantedViews)) {
            checkDeadline();
            vectors.set(vecKey(c.sha256, c.view), c.vec);
          }
        }
        for (const r of records) {
          checkDeadline();
          if (!r.segments) {
            submitted.add(vecKey(r.sha256, r.view));
            continue;
          }
          const list: JobSegment[] = [];
          r.segments.forEach((span, i) => {
            const vector = vectors.get(vecKey(r.sha256, `${r.view}#s${i}`));
            if (vector) list.push({ ...span, vector });
          });
          if (list.length === r.segments.length) segmented.set(vecKey(r.sha256, r.view), list);
        }
      }
      return { space, wanted, cached, segmented, submitted };
    }),
  );
}

export const SOURCE_BATCH = 256;

export async function publishCheckpoint(
  from: number,
  end: number,
  publish: (from: number, end: number) => Promise<void>,
): Promise<void> {
  await publish(from, end);
}

async function publishBatch(
  store: Store,
  tree: string,
  invalidate: boolean,
  write: () => Promise<void>,
): Promise<void> {
  if (
    invalidate &&
    !store.clearBuiltFrom &&
    readOptions().signal &&
    (await store.builtFrom(tree))
  ) {
    throw new GroveIndexError(
      "invalid_input",
      "An interruptible refresh requires Store.clearBuiltFrom to invalidate an earlier build.",
    );
  }
  await publishChanges(async () => {
    if (invalidate) await store.clearBuiltFrom?.(tree);
    await write();
  });
}

export async function removeDocuments(
  store: Store,
  tree: string,
  paths: string[],
  origin: string,
): Promise<void> {
  for (let i = 0; i < paths.length; i += SOURCE_BATCH) {
    const page = paths.slice(i, i + SOURCE_BATCH);
    checkDeadline();
    await writeBatch(store, async (recovered) => {
      if (recovered)
        await checkOwners(
          store,
          tree,
          page.map((path) => ({ path, id: path })),
          origin,
        );
      await publishBatch(store, tree, i === 0, async () => {
        await store.removePaths(tree, page);
        await store.removeSources(tree, page);
      });
    });
    checkDeadline();
  }
}

export async function* sourceBatches<T>(
  store: Store,
  tree: string,
  items: T[],
  pathOf: (item: T) => string,
) {
  if (!items.length) return;
  if (!store.sourcesByPaths) {
    const rows = await store.sources(tree);
    yield { batch: items, held: new Map(rows.map((row) => [row.path, row])) };
    return;
  }
  for (let i = 0; i < items.length; i += SOURCE_BATCH) {
    checkDeadline();
    const batch = items.slice(i, i + SOURCE_BATCH);
    const paths = batch.map(pathOf);
    const rows = await store.sourcesByPaths(tree, paths);
    yield { batch, held: new Map(rows.map((row) => [row.path, row])) };
  }
}

export async function missingPaths(
  store: Store,
  tree: string,
  origin: string,
  listed: Set<string>,
): Promise<string[]> {
  if (!store.sourcePaths) {
    return (await store.sources(tree))
      .filter((s) => s.origin === origin && !listed.has(s.path))
      .map((s) => s.path);
  }
  const gone: string[] = [];
  for await (const page of store.sourcePaths(tree, origin)) {
    checkDeadline();
    for (const path of page) if (!listed.has(path)) gone.push(path);
  }
  return gone;
}

export interface Changes {
  stale: SourceDocument[];
  previous: Map<string, Pick<SourceRow, "sha256" | "meta">>;
}

export function checkOwner(id: string, row: SourceRow | undefined, origin: string) {
  if (row && row.origin !== origin) {
    throw new GroveIndexError("conflict", `Document "${id}" is held by origin "${row.origin}".`, {
      details: { id, origin: row.origin, by: origin },
    });
  }
}

async function checkOwners(
  store: Store,
  tree: string,
  items: Pick<SourceDocument, "path" | "id">[],
  origin: string,
) {
  for await (const { batch, held } of sourceBatches(store, tree, items, (item) => item.path)) {
    for (const item of batch) checkOwner(item.id, held.get(item.path), origin);
  }
}

/** Check the whole listing before mutation. Only stale content needs the old digests. */
export async function sourceChanges(
  store: Store,
  tree: string,
  items: SourceDocument[],
  origin: string,
  fields: Fields,
  rebuild = false,
  hasContent: (item: SourceDocument) => boolean = () => true,
  /** What hears recordings now: one heard by another is stale. */
  by?: string,
): Promise<Changes> {
  const stale: SourceDocument[] = [];
  const previous: Changes["previous"] = new Map();
  for await (const { batch, held } of sourceBatches(store, tree, items, (item) => item.path)) {
    for (const item of batch) {
      const row = held.get(item.path);
      checkOwner(item.id, row, origin);
      if (!rebuild && row) {
        if (item.keep) continue;
        if (
          row.version === item.version &&
          row.meta.split(":", 1)[0] === documentMeta(item, fields) &&
          !heardOtherwise(row.meta, by)
        )
          continue;
        if (hasContent(item)) previous.set(item.path, { sha256: row.sha256, meta: row.meta });
      }
      stale.push(item);
    }
  }
  return { stale, previous };
}

/** Record the head once the whole listing is in the index. */
export async function recordBuild(store: Store, tree: string, head = ""): Promise<void> {
  await store.recordBuiltFrom(tree, { head, at: new Date().toISOString() });
}

/** Brings one tree's rows up to date and returns what it did. */
export async function refreshTree(o: RefreshOptions): Promise<RefreshStats> {
  const { store, source, fields, tree } = o;
  const stats: RefreshStats = {
    written: 0,
    removed: 0,
    embeddedImages: 0,
    embeddedTexts: 0,
    embeddedAudio: 0,
    embeddedVideo: 0,
    transcribedS: 0,
  };
  const skip = o.skip ?? new Set<string>();
  const items = (await source.list()).filter((i) => !skip.has(i.path));
  const changes =
    o.changes ??
    (await readForWrite(store, () =>
      sourceChanges(store, tree, items, originOf(source), fields, false, undefined, heardBy(o)),
    ));
  if (changes.stale.length) store.writes?.();
  if (!o.partial) {
    const listed = new Set(items.map((i) => i.path));
    for (const path of skip) listed.add(path);
    const gone = await missingPaths(store, tree, originOf(source), listed);
    if (gone.length) store.writes?.();
    await removeDocuments(store, tree, gone, originOf(source));
    stats.removed += gone.length;
  }

  const stale = changes.stale.filter((item) => !skip.has(item.path));
  for (let i = 0; i < stale.length; i += BATCH) {
    await refreshBatch(o, stale.slice(i, i + BATCH), changes.previous, stats);
    o.onProgress?.(Math.min(i + BATCH, stale.length), stale.length);
    if (i + BATCH < stale.length) await store.breathe?.();
  }

  // Callers optimize after document writes or removals. Version-only batches also replace sources.
  if (stale.length && stats.written + stats.removed === 0) await tended(store);

  // A folder writes what the refresh records of itself in one commit.
  const together = (work: () => Promise<void>) =>
    store.numbered ? writeBatch(store, work) : work();
  await together(async () => {
    if (
      !o.partial &&
      !skip.size &&
      (o.recordHead || stats.written + stats.removed > 0 || !(await store.builtFrom(tree)))
    ) {
      await recordBuild(store, tree, await source.head?.());
    }
    const recorded = await store.embedders();
    const current = o.embedders.map(embedderRecord);
    if (recorded.length === 0) await store.recordEmbedders(current);
    else {
      const widened = widenedRecords(recorded, current);
      if (widened) await store.recordEmbedders(widened);
    }
  });
  if (!o.deferVectors) stats.embeddedTexts += await storeCanaries(store, o.embedders, o.kept);
  return stats;
}

export interface SpaceWork {
  space: string;
  images: number;
  texts: number;
  audio: number;
  video: number;
  /** With `measure`: what the work measures, each total absent when any of its items cannot be measured. */
  measured?: Measured;
}

export interface Measured {
  tokens?: number;
  pixels?: number;
  audioS?: number;
  videoS?: number;
}

/** How to measure one space's work: its token counter, when it has one. */
export interface Measure {
  tokens?: (text: string) => number;
}

const secondsFor = (w: Pick<Wanted, "content" | "seconds">): number | undefined =>
  w.seconds ??
  (w.content instanceof Uint8Array && w.content.length > 0 ? mediaSeconds(w.content) : undefined);

export function measureOf(
  wanted: Pick<Wanted, "modality" | "content" | "seconds" | "pixels">[],
  m: Measure,
): Measured {
  let tokens: number | undefined = 0;
  let pixels: number | undefined = 0;
  let audioS: number | undefined = 0;
  let videoS: number | undefined = 0;
  const plus = (sum: number | undefined, n: number | undefined) =>
    sum === undefined || n === undefined ? undefined : sum + n;
  for (const w of wanted) {
    checkDeadline();
    if (w.modality === "text") tokens = plus(tokens, m.tokens?.(w.content as string));
    else if (w.modality === "image")
      pixels = plus(
        pixels,
        w.pixels ?? (w.content ? imagePixels(w.content as Uint8Array) : undefined),
      );
    else if (w.modality === "audio") audioS = plus(audioS, secondsFor(w));
    else videoS = plus(videoS, secondsFor(w));
  }
  return {
    ...(tokens !== undefined && { tokens }),
    ...(pixels !== undefined && { pixels }),
    ...(audioS !== undefined && { audioS }),
    ...(videoS !== undefined && { videoS }),
  };
}

export interface PendingWork {
  /** Embeddings still to make, totalled over spaces. */
  images: number;
  texts: number;
  audio: number;
  video: number;
  spaces: SpaceWork[];
  /** Distinct audio views still to embed in at least one space. */
  audioWindows: number;
  needsTranscriber: boolean;
  /** Known seconds of audio a sync would transcribe. */
  transcribeS: number;
  /** sha256 hex over the stale documents' versions, the removed paths and every space's key. */
  fingerprint: string;
}

/**
 * What `refreshTree` would embed, decided the same way and without embedding, transcribing or
 * writing: stale items are loaded and hashed, touched-but-identical ones skipped, and content
 * already in a space's vector cache or shared within the pending work counted once or not at all.
 * With `rebuild` the tree's rows are taken as gone, so every document is stale; the vector cache
 * still answers.
 */
export async function pendingWork(o: {
  store: Store;
  embedders: Embedder[];
  transcriber?: Transcriber;
  language?: string;
  source: Source;
  fields: Fields;
  tree: string;
  rebuild?: boolean;
  changes?: Changes;
  /** Which spaces to measure (tokens, pixels, seconds), and how; a space it returns nothing for is only counted. */
  measure?: (space: Embedder) => Measure | undefined;
}): Promise<PendingWork> {
  const { store, source, fields, tree } = o;
  const items = await source.list();
  checkDeadline();
  const { stale, previous } =
    o.changes ??
    (await sourceChanges(
      store,
      tree,
      items,
      originOf(source),
      fields,
      o.rebuild,
      undefined,
      heardBy(o),
    ));
  checkDeadline();
  const gone = o.rebuild
    ? []
    : (await missingPaths(store, tree, originOf(source), new Set(items.map((i) => i.path)))).sort();

  const hashed = memoFor(store, source);
  for (const k of hashed.keys()) if (k.startsWith(`${tree}\0`)) hashed.delete(k);
  const pieces: Piece[] = [];
  const changed: string[][] = [];
  let needsTranscriber = false;
  let transcribeS = 0;
  for (const item of stale) {
    checkDeadline();
    const model = passageModelOf(o.embedders);
    const loaded = await source.load(item, model);
    checkDeadline();
    const sha256 = loaded.sha256 ?? sha256Hex(loaded.bytes);
    const suffix = metaSuffix(loaded.views, o);
    hashed.set(hashKey(tree, item), { sha256, suffix });
    const meta = documentMeta(item, fields) + suffix;
    const was = previous.get(item.path);
    changed.push([item.path, item.version, meta]);
    if (was && was.sha256 === sha256 && was.meta === meta) continue;
    pieces.push(
      ...(await preparePassages(model, item, piecesOf(loaded.views, item, fields, model, true))),
    );
    if (o.transcriber) {
      for (const v of transcriptionAudio(loaded.views, "metadata")) {
        needsTranscriber = true;
        transcribeS += secondsOf(v.anchor) ?? v.seconds ?? 0;
      }
    }
  }
  const spaces: SpaceWork[] = [];
  const windows = new Set<string>();
  for (const { space, wanted, cached, segmented, submitted } of await missingBy(
    store,
    o.tree,
    o.embedders,
    pieces,
  )) {
    checkDeadline();
    const work: SpaceWork = { space: space.id, images: 0, texts: 0, audio: 0, video: 0 };
    const todo: Wanted[] = [];
    for (const [k, w] of wanted) {
      checkDeadline();
      // A submitted job is only polled: nothing of it is sent again, so nothing of it is counted.
      if (cached.has(k) || segmented.has(k) || submitted.has(k) || w.content === undefined) {
        continue;
      }
      todo.push(w);
      if (w.modality === "image") work.images++;
      else if (w.modality === "video") work.video++;
      else if (w.modality === "audio") {
        work.audio++;
        windows.add(w.sha256);
      } else work.texts++;
    }
    checkDeadline();
    const canary = await pendingCanary(store, space);
    if (canary) {
      work.texts++;
      todo.push(canary);
    }
    checkDeadline();
    const m = o.measure?.(space);
    if (m) work.measured = measureOf(todo, m);
    spaces.push(work);
  }
  checkDeadline();
  const fingerprint = sha256Hex(
    JSON.stringify({
      changed: changed.sort(),
      gone,
      embedders: o.embedders.map(embedderKey),
      rebuild: o.rebuild ?? false,
    }),
  );
  return {
    images: spaces.reduce((n, s) => n + s.images, 0),
    texts: spaces.reduce((n, s) => n + s.texts, 0),
    audio: spaces.reduce((n, s) => n + s.audio, 0),
    video: spaces.reduce((n, s) => n + s.video, 0),
    spaces,
    audioWindows: windows.size,
    needsTranscriber,
    transcribeS,
    fingerprint,
  };
}

/** Audio views that are pieces of one recording, in time order. */
interface Recording {
  /** The view the recording is, when it is one view with no time of its own. */
  view?: string;
  pieces: LoadedView[];
}

/** The document's recordings: every view with a time is a piece of one; each other view is its own. */
function recordingsOf(views: LoadedView[]): Recording[] {
  const audio = transcriptionAudio(views, "run");
  const timed = audio.filter((v) => secondsOf(v.anchor) !== undefined);
  timed.sort((a, b) => startOf(a.anchor) - startOf(b.anchor));
  return [
    ...(timed.length > 0 ? [{ pieces: timed }] : []),
    ...audio
      .filter((v) => secondsOf(v.anchor) === undefined)
      .map((v) => ({ view: v.view, pieces: [v] })),
  ];
}

/**
 * The recording's samples, one piece at a time. What a piece repeats of the one before is dropped.
 * `onUnreadable` hears of a piece that can't be read, before the error ends the samples.
 */
async function* samplesOf(
  { pieces }: Recording,
  onUnreadable: (error: GroveIndexError) => void,
): AsyncIterable<AudioSamples> {
  let heardS = 0;
  for (const piece of pieces) {
    checkDeadline();
    let heard: AudioSamples;
    try {
      const wav = await viewBytes(piece);
      if (!wav?.length) continue;
      heard = await viewSamples(wav);
    } catch (error) {
      if (unreadable(error)) onUnreadable(error);
      throw error;
    }
    const { samples, sampleRate } = heard;
    const startS = startOf(piece.anchor);
    const repeated = Math.max(0, Math.round((heardS - startS) * sampleRate));
    if (repeated >= samples.length) continue;
    yield {
      samples: samples.subarray(repeated),
      sampleRate,
      startS: startS + repeated / sampleRate,
    };
    heardS = startS + samples.length / sampleRate;
  }
}

function passageContext(item: SourceDocument, piece: Piece): string {
  if (piece.context !== undefined) return piece.context;
  const title =
    [item.passageTitle, item.fields?.title, item.fields?.name, item.path.split("/").at(-1)].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    ) ?? item.id;
  const path = piece.anchor && "section" in piece.anchor ? piece.anchor.section : [];
  return [title, ...path].join(" › ");
}

// Canonical views have already been split at source boundaries. Arbitrary source views,
// document fields and generated transcript segments still need the same window guard.
async function preparePassages(
  model: PassageModel | undefined,
  item: SourceDocument,
  pieces: Piece[],
): Promise<Piece[]> {
  if (!model) return pieces;
  const prepared: Piece[] = [];
  for (const piece of pieces) {
    // Counting the tokens of a long document takes seconds, during which others want answers.
    if (prepared.length > 0) await setImmediate();
    prepared.push(...fitted(model, piece, () => passageContext(item, piece)));
  }
  return prepared;
}

/** The piece with its label, cut into passages when it does not fit the model's window. */
export function fitted(model: PassageModel, piece: Piece, labelled: () => string): Piece[] {
  if (piece.modality !== "text") return [piece];
  const label = labelled();
  const input = passageInput(model, label, piece.content as string);
  if (model.count(input) <= model.window) {
    return [{ ...piece, context: label, passage: { content: input, sha256: sha256Hex(input) } }];
  }
  const [title = "", ...path] = label.split(" › ");
  const document = (piece.markdown ? wrapMarkdown : plainDocument)(piece.text);
  return passages(document, [title, ...path], model).map(({ plain, text, context }, i) => {
    const content = passageInput(model, context, plain);
    return {
      ...piece,
      keyView: i === 0 ? piece.keyView : `${piece.keyView}#p${i}`,
      text: piece.markdown ? text : plain,
      context,
      content: plain,
      sha256: sha256Hex(plain),
      passage: { content, sha256: sha256Hex(content) },
    };
  });
}

/** The pieces a refresh makes of a document whose views are all text. */
export const textPieces = (
  spaces: Embedder[],
  item: SourceDocument,
  views: LoadedView[],
  fields: Fields,
): Promise<Piece[]> => {
  const model = passageModelOf(spaces);
  return preparePassages(model, item, piecesOf(views, item, fields, model));
};

const pagesOf = (views: LoadedView[]) =>
  new Set(views.flatMap(({ anchor }) => (anchor && "page" in anchor ? [anchor.page] : []))).size;

/** Embeds this content, and has what each request is answered kept at once. */
type KeepAll = (some: Wanted[], embed: () => Promise<Float32Array[]>) => Promise<Float32Array[]>;

/** A job can give a clip several independently searchable spans. */
export function segmentsOf(p: Piece, asked: Embedded["asked"]) {
  const base = startOf(p.anchor);
  return asked.flatMap(({ space, segmented }, n) =>
    (segmented.get(vecKey(p.sha256, VECTOR_TAG[p.modality])) ?? []).map((seg, i) => ({
      key: `${p.keyView}#s${n}.${i}`,
      view: `${p.view}#s${n}.${i}`,
      ...(seg.startS !== undefined &&
        seg.endS !== undefined && {
          anchor: { startS: base + seg.startS, endS: base + seg.endS },
        }),
      vectors: { [space.id]: seg.vector },
    })),
  );
}

export function vectorsOf(p: Piece, embedders: Embedder[], bySpace: Embedded["bySpace"]) {
  const vectors: Row["vectors"] = {};
  for (const space of embedders) {
    if (!indexedInputs(space, embedders).includes(p.modality)) continue;
    const hash = space.passageModel && p.passage ? p.passage.sha256 : p.sha256;
    const vec = bySpace.get(space.id)?.get(vecKey(hash, VECTOR_TAG[p.modality]));
    if (vec) vectors[space.id] = vec;
  }
  return vectors;
}

/** The vectors of a batch's pieces. */
interface Embedded {
  asked: Awaited<ReturnType<typeof missingBy>>;
  /** Every vector by its space's id and then content. */
  bySpace: Map<string, Map<string, Float32Array>>;
  /** Those that were made now, by cache key. */
  fresh: Map<string, CachedVector[]>;
}

/**
 * The vectors of these pieces in every space: from the space's cache, and made where that lacks
 * them. With `damaged`, media that cannot be read goes there by its hash in place of failing.
 */
export async function embedPieces(
  {
    store,
    tree,
    embedders,
    kept,
    checkpointLocal,
  }: Pick<RefreshOptions, "store" | "tree" | "embedders" | "kept"> & { checkpointLocal?: boolean },
  pieces: Piece[],
  stats: Pick<RefreshStats, "embeddedImages" | "embeddedTexts" | "embeddedAudio" | "embeddedVideo">,
  damaged?: Map<string, GroveIndexError>,
  skip?: (space: Embedder, piece: Piece) => boolean,
): Promise<Embedded> {
  // Vectors by content: each space's cache first, its embedder only for what it has never seen.
  const bySpace = new Map<string, Map<string, Float32Array>>();
  const asked = await missingBy(store, tree, embedders, pieces, skip);
  checkDeadline();
  const segmentedBy = asked.map((a) => a.segmented);
  // Job runs of one batch poll side by side, but the store takes no lock of its own (a Lance
  // store creating its `jobs` table twice at once fails), so their reads and writes go one at a time.
  const serial = serialQueue();
  const calls = asked.flatMap(({ space, wanted, cached, segmented }) => {
    bySpace.set(space.id, cached);
    const missing = [...wanted.entries()]
      .filter(
        ([k, w]) => !cached.has(k) && !segmented.has(k) && (w.content !== undefined || w.reads),
      )
      .map(([, w]) => w);
    return (["image", "text", "audio", "video"] as const).flatMap((modality) => {
      const todo = missing.filter((w) => w.modality === modality);
      if (todo.length === 0) return [];
      /** Has `kept` told of each answer that `embed` gets for these. */
      const keepAll: KeepAll = async (some, embed) => {
        if (!kept) return embed();
        if (!isHosted(space)) {
          const vectors = await embed();
          if (checkpointLocal && todo.length > some.length)
            await kept(
              cacheKey(tree, space),
              some.map(({ sha256, view }, i) => ({ sha256, view, vec: vectors[i]! })),
            );
          return vectors;
        }
        const by = new Map(some.map((w) => [w.content, w]));
        return keepingAnswers(
          (items, vectors) =>
            kept(
              cacheKey(tree, space),
              items.map((item, i) => {
                const { sha256, view } = by.get(item)!;
                return { sha256, view, vec: vectors[i]! };
              }),
            ),
          embed,
        );
      };
      // Cap a submitted local model call so a kill loses at most one batch.
      // Hosted models already report their own request boundaries.
      const texts = async () => {
        const batch = 16;
        const send = (some: Wanted[]) =>
          keepAll(some, () => space.embedTexts(some.map((w) => w.content as string)));
        if (!checkpointLocal || isHosted(space) || todo.length <= batch) return send(todo);
        const vectors: Float32Array[] = [];
        for (let i = 0; i < todo.length; i += batch) {
          checkDeadline();
          vectors.push(...(await send(todo.slice(i, i + batch))));
        }
        return vectors;
      };
      const call: () => Promise<(Float32Array | JobSegment[])[]> = space.jobs?.inputs.includes(
        modality,
      )
        ? () => runJobs(store, tree, serial, space, modality, todo, damaged)
        : modality === "text"
          ? texts
          : () => mediaVectors(space, modality, todo, damaged, keepAll);
      return [{ space, modality, todo, result: embedding(modality, todo, call) }];
    });
  });
  const settled = await Promise.allSettled(calls.map((c) => c.result));
  checkDeadline();
  for (const s of settled) if (s.status === "rejected") throw s.reason;
  const fresh = new Map<string, CachedVector[]>();
  calls.forEach((c, i) => {
    const vecs = (settled[i] as PromiseFulfilledResult<(Float32Array | JobSegment[])[]>).value;
    const mine = fresh.get(cacheKey(tree, c.space)) ?? [];
    c.todo.forEach((w, j) => {
      const got = vecs[j] as Float32Array | JobSegment[];
      if (Array.isArray(got)) {
        segmentedBy[asked.findIndex((a) => a.space === c.space)]?.set(
          vecKey(w.sha256, w.view),
          got,
        );
        return;
      }
      const vec = got;
      mine.push({ sha256: w.sha256, view: w.view, vec });
      bySpace.get(c.space.id)?.set(vecKey(w.sha256, w.view), vec);
    });
    fresh.set(cacheKey(tree, c.space), mine);
    if (c.modality === "image") stats.embeddedImages += c.todo.length;
    else if (c.modality === "video") stats.embeddedVideo += c.todo.length;
    else if (c.modality === "audio") stats.embeddedAudio += c.todo.length;
    else stats.embeddedTexts += c.todo.length;
  });
  return { asked, bySpace, fresh };
}

async function refreshBatch(
  o: RefreshOptions,
  batch: SourceDocument[],
  previous: Changes["previous"],
  stats: RefreshStats,
): Promise<void> {
  const { store, embedders, source, fields, tree } = o;
  const origin = originOf(source);
  const sources: SourceRow[] = [];
  const toWrite: { item: SourceDocument; sha256: string; pieces: Piece[] }[] = [];

  const hashed = memoFor(store, source);
  const gate = o.transcriber;
  for (const item of batch) {
    checkDeadline();
    checkDocument(item, fields);
    const key = hashKey(tree, item);
    const memo = hashed.get(key);
    hashed.delete(key);
    const listedMeta = documentMeta(item, fields);
    const was = previous.get(item.path);
    const identical = (sha: string, meta: string) =>
      was !== undefined && was.sha256 === sha && was.meta === meta;
    // Touched but identical: only the version changes, and the file need not be read again.
    if (memo !== undefined && identical(memo.sha256, listedMeta + memo.suffix)) {
      sources.push({
        tree,
        path: item.path,
        origin,
        version: item.version,
        sha256: memo.sha256,
        meta: listedMeta + memo.suffix,
      });
      continue;
    }
    const model = passageModelOf(o.embedders);
    const loaded = await source.load(item, model);
    checkDeadline();
    if (was && loaded.problem?.again) {
      o.unread?.push({ id: item.id, ...loaded.problem });
      continue;
    }
    const sha256 = loaded.sha256 ?? memo?.sha256 ?? sha256Hex(loaded.bytes);
    const meta = listedMeta + metaSuffix(loaded.views, o);
    const version = keptVersion(item.version, loaded.problem);
    sources.push({ tree, path: item.path, origin, version, sha256, meta });
    if (identical(sha256, meta)) continue;
    const pieces = piecesOf(loaded.views, item, fields, model);
    if (gate) {
      for (const recording of recordingsOf(loaded.views)) {
        if (gated(gate) && !o.transcriberNamed) throw transcriberNotNamed(gate);
        checkDeadline();
        const { signal } = readOptions();
        let broken: GroveIndexError | undefined;
        const heard = await reading(() =>
          outside(() =>
            gate.transcribe(
              samplesOf(recording, (error) => {
                broken = error;
              }),
              {
                ...(o.language !== undefined && { language: o.language }),
                ...(signal && { signal }),
              },
            ),
          ),
        ).catch((error) => {
          if (!broken || !o.unread) throw error;
          o.unread.push({ id: item.id, ...problemOf(broken) });
        });
        if (!heard) continue;
        const { segments, audioS, warnings } = heard;
        const { view } = recording;
        const unknown =
          segments.length > 0 && warnings.some((w) => w.code === "language_unsupported");
        if (unknown) {
          const error = unknownLanguage(gate!.id);
          if (o.unread === undefined) throw error;
          o.unread.push({ id: item.id, code: error.code, message: error.message });
        }
        // What was heard is right, though some of it may be missing: it is indexed and reported.
        for (const { code, message } of warnings) {
          if (code !== "language_unsupported") {
            const document = { id: item.id, code: "decode_failed", message: `${message}.` };
            if (o.unread) o.unread.push(document);
            else o.partly?.(document, code);
          }
        }
        (unknown ? [] : segments).forEach(({ startS, endS, text: raw }, i) => {
          const text = o.secrets?.text(raw) ?? raw;
          pieces.push({
            view: view === undefined ? `t${i}` : `${view}#t${i}`,
            keyView: view === undefined ? `#t${i}` : `${keyPart(view)}#t${i}`,
            kind: "transcript",
            anchor: { startS, endS },
            modality: "text",
            sha256: sha256Hex(text),
            content: text,
            text,
          });
        });
        // The seconds `pending()` counted, so what was asked for is what is reported.
        const seconds =
          view === undefined
            ? recording.pieces.reduce((sum, v) => sum + (secondsOf(v.anchor) ?? 0), 0)
            : audioS;
        stats.transcribedS += seconds;
        operation()?.add("transcribedS", seconds);
      }
    }
    toWrite.push({ item, sha256, pieces: await preparePassages(model, item, pieces) });
    if (!o.span) operation()?.add("pages", pagesOf(loaded.views));
  }

  const damaged = new Map<string, GroveIndexError>();
  const inputs = toWrite.flatMap((w) => w.pieces);
  o.deferVectors?.push(...inputs);
  const { asked, bySpace, fresh }: Embedded = o.deferVectors
    ? { asked: [], bySpace: new Map(), fresh: new Map() }
    : await embedPieces(o, inputs, stats, o.unread && damaged);
  for (const { item, pieces } of [...toWrite]) {
    const error = pieces.map((p) => damaged.get(p.sha256)).find((e) => e !== undefined);
    // The transcriber may have reported it.
    if (error && !o.unread?.some((u) => u.id === item.id && u.message === error.message))
      o.unread?.push({ id: item.id, ...problemOf(error) });
    const again = o.unread?.find((u) => u.id === item.id && u.again);
    if (!again) continue;
    const at = sources.findIndex((row) => row.path === item.path);
    const row = sources[at]!;
    row.version = keptVersion(row.version, again);
    row.sha256 = contentHash(row.sha256, again);
    // What the index holds of it stays until it can be read.
    if (previous.has(item.path)) {
      sources.splice(at, 1);
      toWrite.splice(
        toWrite.findIndex((w) => w.item === item),
        1,
      );
    }
  }
  const rows: Row[] = toWrite.flatMap(({ item, sha256, pieces }) =>
    pieces.flatMap((p) => {
      const vectors = vectorsOf(p, embedders, bySpace);
      const context = p.modality === "text" ? passageContext(item, p) : "";
      const own = {
        tree,
        id: item.id,
        uri: item.uri,
        path: item.path,
        // A media lookup must identify this view, never the enclosing document or its version.
        sha256: p.modality === "text" ? sha256 : p.sha256,
        viewKind: p.kind,
        text: p.text,
        ...(o.deferVectors && context && { passageLabel: context }),
        ...(context && { searchText: `${context}\n${p.text}` }),
        fields: Object.fromEntries(
          Object.entries(item.fields ?? {}).filter(([, value]) => value !== undefined),
        ) as Row["fields"],
        provenance: { ...item.provenance, origin },
        ...(item.metadata && { metadata: item.metadata }),
        ...(item.sidecar && { sidecar: item.sidecar }),
      };
      const timed = segmentsOf(p, asked).map((segment) => ({
        ...own,
        ...segment,
        key: rowKey(tree, item.path, segment.key),
      }));
      return [
        {
          ...own,
          key: rowKey(tree, item.path, p.keyView),
          view: p.view,
          ...(p.anchor && { anchor: p.anchor }),
          vectors,
        },
        ...timed,
      ];
    }),
  );
  await publishCheckpoint(0, batch.length, async (from, end) => {
    const documents = batch.slice(from, end);
    const paths = new Set(documents.map((item) => item.path));
    const writes = toWrite.filter((w) => paths.has(w.item.path));
    checkDeadline();
    await writeBatch(store, async (recovered) => {
      // Loading content and embedding may have outlived what the preflight read.
      if (recovered) await checkOwners(store, tree, documents, origin);
      for (const space of embedders) {
        const ek = cacheKey(tree, space);
        const vectors = fresh.get(ek);
        if (!vectors?.length) continue;
        const wanted = wantedBy(
          space,
          embedders,
          writes.flatMap((w) => w.pieces),
        );
        const mine = vectors.filter((v) => wanted.has(vecKey(v.sha256, v.view)));
        if (mine.length) await store.cacheVectors(ek, mine);
      }
      // An interrupted refresh may have no stale paths left to rewrite on retry.
      const first = stats.written + stats.removed === 0 && from === 0;
      const invalidate = !o.partial && first;
      // An index's first save also says what embedded it.
      if (first && (await store.embedders()).length === 0)
        await store.recordEmbedders(embedders.map(embedderRecord));
      await publishBatch(store, tree, invalidate, async () => {
        // Views can change with the content, so a rewritten file's old rows go.
        await store.replacePaths(
          tree,
          writes.map((w) => w.item.path),
          rows.filter((row) => paths.has(row.path)),
        );
        await store.putSources(sources.slice(from, end));
      });
    });
    checkDeadline();
  });
  if (o.secrets) for (const { item } of toWrite) o.secrets.written(item.id);
  stats.written += toWrite.length;
}

/**
 * Embeds the media of a document into the vector cache of further spaces, for a table that is
 * built with them. What cannot be read has no vector there.
 */
export async function cacheMedia(
  o: Pick<RefreshOptions, "store" | "tree" | "embedders" | "kept">,
  media: { views: LoadedView[] } | Piece[],
): Promise<void> {
  const pieces = Array.isArray(media)
    ? media.filter((p) => p.modality !== "text")
    : media.views.flatMap((v): Piece[] => {
        const kind = viewKind(v);
        const modality = modalityOf(kind);
        if (modality === "text") return [];
        const content = modality === "image" ? v.image : modality === "audio" ? v.audio : v.video;
        return [
          {
            view: v.view,
            keyView: keyPart(v.view),
            kind,
            modality,
            sha256: viewSha256(v),
            text: "",
            ...(v.anchor && { anchor: v.anchor }),
            ...(content && { content }),
            ...(v.read && { read: () => viewBytes(v) }),
            ...(v.pixels !== undefined && { pixels: v.pixels }),
            ...(v.seconds !== undefined && { seconds: v.seconds }),
          },
        ];
      });
  if (!pieces.length) return;
  const none = { embeddedImages: 0, embeddedTexts: 0, embeddedAudio: 0, embeddedVideo: 0 };
  const { fresh } = await embedPieces(o, pieces, none, new Map());
  for (const [embedder, vectors] of fresh)
    if (vectors.length) await o.store.cacheVectors(embedder, vectors);
}

/** What embedding holds at once of media it reads again, unless a single view has more. */
const GROUP_BYTES = 32 * 1024 * 1024;

/** The bytes to embed, or nothing where no view that has them can be read again, which goes into `damaged`. */
async function bytesOf(
  { sha256, content, reads = [] }: Wanted,
  damaged?: Map<string, GroveIndexError>,
): Promise<Uint8Array | undefined> {
  if (content !== undefined) return content as Uint8Array;
  let failed: GroveIndexError | undefined;
  for (const read of reads) {
    try {
      return await read();
    } catch (error) {
      if (!damaged || !unreadable(error)) throw error;
      failed ??= error;
    }
  }
  if (failed) damaged?.set(sha256, failed);
  return undefined;
}

/**
 * One vector per image, clip or video, read and embedded a group at a time. What can't be read or
 * decoded goes into `damaged` and leaves `todo`.
 */
async function mediaVectors(
  space: Embedder,
  modality: "image" | "audio" | "video",
  todo: Wanted[],
  damaged: Map<string, GroveIndexError> | undefined,
  keepAll: KeepAll,
): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  const done: Wanted[] = [];
  let group: Wanted[] = [];
  let size = 0;
  const embed = async () => {
    if (group.length === 0) return;
    const bytes = () => group.map((w) => w.content as Uint8Array);
    vectors.push(
      ...(await keepAll(group, () =>
        modality === "image"
          ? imageVectors(space, group, damaged)
          : modality === "audio"
            ? space.embedAudio!(bytes())
            : space.embedVideo!(bytes()),
      )),
    );
    done.push(...group.map(({ content: _embedded, ...w }) => w));
    group = [];
    size = 0;
  };
  for (const w of todo) {
    checkDeadline();
    const content = await bytesOf(w, damaged);
    if (content === undefined) continue;
    group.push({ ...w, content });
    // What is in memory anyway goes to the embedder at once.
    if (w.content === undefined) size += content.length;
    if (size >= GROUP_BYTES) await embed();
  }
  await embed();
  todo.splice(0, todo.length, ...done);
  return vectors;
}

/**
 * One vector per image. An image the embedder cannot decode goes into `damaged` in place of
 * stopping the others, and leaves `todo`.
 */
async function imageVectors(
  space: Embedder,
  todo: Wanted[],
  damaged?: Map<string, GroveIndexError>,
): Promise<Float32Array[]> {
  while (todo.length > 0) {
    try {
      return await space.embedImages!(todo.map((w) => w.content as Uint8Array));
    } catch (error) {
      const at = error instanceof GroveIndexError ? error.details.image : undefined;
      if (!damaged || typeof at !== "number" || !todo[at]) throw error;
      damaged.set(todo[at].sha256, error as GroveIndexError);
      todo.splice(at, 1);
      checkDeadline();
    }
  }
  return [];
}

/**
 * Runs one modality's content as the space's embedding jobs: submits what has no recorded job,
 * resumes what has one, and polls until each is ready. Each id is recorded before anything else
 * is sent or polled, and each result stored as it arrives.
 */
async function runJobs(
  store: Store,
  tree: string,
  serial: <T>(f: () => Promise<T>) => Promise<T>,
  space: Embedder,
  modality: EmbedderInput,
  todo: Wanted[],
  damaged?: Map<string, GroveIndexError>,
): Promise<(Float32Array | JobSegment[])[]> {
  const jobs = space.jobs!;
  const ek = cacheKey(tree, space);
  const recorded = new Map(
    (await serial(() => store.jobs(ek, todo)))
      .filter((r) => !r.segments)
      .map((r) => [vecKey(r.sha256, r.view), r.job]),
  );
  const ids = new Map<string, string>();
  for (const w of todo) {
    checkDeadline();
    const key = vecKey(w.sha256, w.view);
    let id = recorded.get(key);
    if (id === undefined) {
      const content = await bytesOf(w, damaged);
      if (content === undefined) continue;
      const job = await jobs.submit(modality, content);
      await serial(() => store.recordJobs(ek, [{ sha256: w.sha256, view: w.view, job }]));
      id = job;
    }
    ids.set(key, id);
  }
  todo.splice(0, todo.length, ...todo.filter((w) => ids.has(vecKey(w.sha256, w.view))));
  const out = new Map<string, Float32Array | JobSegment[]>();
  const deadline = Date.now() + jobs.timeoutMs;
  let waiting = todo;
  for (;;) {
    const still: Wanted[] = [];
    for (const w of waiting) {
      checkDeadline();
      const job = ids.get(vecKey(w.sha256, w.view)) as string;
      const key = { sha256: w.sha256, view: w.view };
      const state = await jobs.poll(job);
      checkDeadline();
      if (state.status === "processing") {
        still.push(w);
        continue;
      }
      const failed = async (reason: string): Promise<never> => {
        await serial(() => store.removeJobs(ek, [key]));
        throw new GroveIndexError("remote_failed", `${space.id} job ${job} failed: ${reason}`, {
          details: { job, reason },
          hint: "sync again to submit it again",
        });
      };
      if (state.status === "failed") return failed(state.reason);
      const segs = state.segments;
      if (segs.length === 0) return failed("the job returned no embeddings");
      const only = segs[0] as (typeof segs)[number];
      if (segs.length === 1 && only.startS === undefined && only.endS === undefined) {
        await serial(() =>
          writeBatch(store, () =>
            publishChanges(async () => {
              await store.cacheVectors(ek, [{ ...key, vec: only.vector }]);
              await store.removeJobs(ek, [key]);
            }),
          ),
        );
        out.set(vecKey(w.sha256, w.view), only.vector);
        continue;
      }
      const record: JobRecord = {
        ...key,
        job,
        segments: segs.map((s) => ({
          ...(s.startS !== undefined && { startS: s.startS }),
          ...(s.endS !== undefined && { endS: s.endS }),
        })),
      };
      await serial(() =>
        writeBatch(store, () =>
          publishChanges(async () => {
            await store.cacheVectors(
              ek,
              segs.map((s, i) => ({ ...key, view: `${w.view}#s${i}`, vec: s.vector })),
            );
            await store.recordJobs(ek, [record]);
          }),
        ),
      );
      out.set(
        vecKey(w.sha256, w.view),
        segs.map((s) => ({
          ...(s.startS !== undefined && { startS: s.startS }),
          ...(s.endS !== undefined && { endS: s.endS }),
          vector: s.vector,
        })),
      );
    }
    waiting = still;
    if (waiting.length === 0) break;
    if (Date.now() >= deadline) {
      throw new GroveIndexError(
        "remote_failed",
        `${space.id} jobs still running after ${jobs.timeoutMs} ms`,
        {
          details: { jobs: waiting.map((w) => ids.get(vecKey(w.sha256, w.view))) },
          hint: "sync again to resume them; their ids are recorded",
        },
      );
    }
    await new Promise((r) => setTimeout(r, jobs.pollIntervalMs));
  }
  return todo.map((w) => out.get(vecKey(w.sha256, w.view)) as Float32Array | JobSegment[]);
}

/** Runs each function it is given after the one before it has settled, failed or not. */
function serialQueue(): <T>(f: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(f: () => Promise<T>) => {
    const run = tail.then(f, f);
    tail = run.catch(() => undefined);
    return run;
  };
}
