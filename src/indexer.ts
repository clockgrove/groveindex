/**
 * Freshness: stat the tree's indexable documents, compare them with `sources`, hash only
 * changed media, take vectors from the cache, embed only unseen content, and drop rows for
 * documents that are gone. The caller holds the write lock.
 */
import type { Embedder } from "./embedder.ts";
import {
  checkDocument,
  documentMeta,
  documentText,
  sha256Hex,
  type Source,
  type SourceDocument,
} from "./source.ts";
import type { CachedVector, EmbedderRecord, Fields, Row, SourceRow, Store } from "./store.ts";

/** The `view` under which a text's vector is cached. */
export const TEXT_VIEW = "#text";
const BATCH = 64;

export interface RefreshStats {
  /** Documents whose rows were written: added, changed, or with changed fields. */
  written: number;
  removed: number;
  /** Content the embedder was asked for. */
  embeddedImages: number;
  embeddedTexts: number;
}

export interface RefreshOptions {
  store: Store;
  embedder: Embedder;
  source: Source;
  fields: Fields;
  tree: string;
  onProgress?: (done: number, total: number) => void;
  /** Paths neither removed nor refreshed: their rows and sources stay as they are. */
  skip?: ReadonlySet<string>;
  /** Whether to record built-from (default true). */
  recordBuiltFrom?: boolean;
}

/** The items whose size, mtime or meta differ from what `known` holds, or that it lacks. */
export function staleDocuments(
  known: Map<string, SourceRow>,
  items: SourceDocument[],
  fields: Fields,
): SourceDocument[] {
  return items.filter((item) => {
    const s = known.get(item.path);
    return (
      !s ||
      s.size !== item.size ||
      s.mtimeMs !== item.mtimeMs ||
      s.meta !== documentMeta(item, fields)
    );
  });
}

export const embedderRecord = (e: Embedder): EmbedderRecord => ({
  id: e.id,
  revision: e.revision,
  dimension: e.dimension,
});

export const embedderKey = (e: Embedder): string => `${e.id}@${e.revision}`;

/**
 * Hashes `pendingWork` took, for `refreshTree` to reuse in the same paid run. Scoped to the store
 * and the source object, so neither another index nor another request's content can answer for
 * this one; within that, keyed by the stat the index already trusts, so a changed file misses.
 * Each tree's entries are replaced by its next `pendingWork` and deleted as `refreshTree` consumes them.
 */
const memos = new WeakMap<Store, WeakMap<Source, Map<string, string>>>();
function memoFor(store: Store, source: Source): Map<string, string> {
  let bySource = memos.get(store);
  if (!bySource) memos.set(store, (bySource = new WeakMap()));
  let m = bySource.get(source);
  if (!m) bySource.set(source, (m = new Map()));
  return m;
}
const hashKey = (tree: string, item: SourceDocument) =>
  `${tree}\0${item.path}\0${item.size}\0${item.mtimeMs}`;

const vecKey = (sha256: string, view: string) => `${sha256}\0${view}`;

/** Brings one tree's rows up to date. Returns what it did; writes nothing when nothing changed. */
export async function refreshTree(o: RefreshOptions): Promise<RefreshStats> {
  const { store, source, fields, tree } = o;
  const stats: RefreshStats = { written: 0, removed: 0, embeddedImages: 0, embeddedTexts: 0 };
  const skip = o.skip ?? new Set<string>();
  const items = (await source.list()).filter((i) => !skip.has(i.path));
  const known = new Map(
    (await store.sources(tree)).filter((s) => !skip.has(s.path)).map((s) => [s.path, s]),
  );
  const listed = new Set(items.map((i) => i.path));

  const gone = [...known.keys()].filter((p) => !listed.has(p));
  if (gone.length > 0) {
    await store.removePaths(tree, gone);
    await store.removeSources(tree, gone);
    stats.removed = gone.length;
  }

  const stale = staleDocuments(known, items, fields);
  for (let i = 0; i < stale.length; i += BATCH) {
    await refreshBatch(o, stale.slice(i, i + BATCH), known, stats);
    o.onProgress?.(Math.min(i + BATCH, stale.length), stale.length);
  }

  if (
    o.recordBuiltFrom !== false &&
    (stats.written + stats.removed > 0 || !(await store.builtFrom(tree)))
  ) {
    const head = (await source.head?.()) ?? "";
    await store.recordBuiltFrom(tree, { head, at: new Date().toISOString() });
  }
  if (!(await store.embedder())) await store.recordEmbedder(embedderRecord(o.embedder));
  return stats;
}

export interface PendingWork {
  images: number;
  texts: number;
  /** sha256 hex over the stale documents, the removed paths and the embedder key. */
  fingerprint: string;
}

/**
 * What `refreshTree` would embed, decided the same way and without embedding or writing: stale
 * items are loaded and hashed, touched-but-identical ones skipped, and content already in the
 * vector cache or shared within the pending work counted once or not at all. With `rebuild`
 * the tree's rows are taken as gone, so every document is stale; the vector cache still answers.
 */
export async function pendingWork(o: {
  store: Store;
  embedder: Embedder;
  source: Source;
  fields: Fields;
  tree: string;
  rebuild?: boolean;
}): Promise<PendingWork> {
  const { store, source, fields, tree } = o;
  const ek = embedderKey(o.embedder);
  const items = await source.list();
  const known = new Map((o.rebuild ? [] : await store.sources(tree)).map((s) => [s.path, s]));
  const listed = new Set(items.map((i) => i.path));
  const gone = [...known.keys()].filter((p) => !listed.has(p)).sort();
  const stale = staleDocuments(known, items, fields);

  const hashed = memoFor(store, source);
  for (const k of hashed.keys()) if (k.startsWith(`${tree}\0`)) hashed.delete(k);
  const wanted = new Map<string, { sha256: string; view: string; image: boolean }>();
  const changed: string[][] = [];
  for (const item of stale) {
    const loaded = await source.load(item);
    const sha256 = loaded.sha256 ?? sha256Hex(loaded.bytes);
    hashed.set(hashKey(tree, item), sha256);
    const meta = documentMeta(item, fields);
    const was = known.get(item.path);
    changed.push([item.path, String(item.size), String(item.mtimeMs), meta]);
    if (was && was.sha256 === sha256 && was.meta === meta) continue;
    for (const v of loaded.views) {
      const viewSha = v.sha256 ?? sha256Hex(v.image);
      wanted.set(vecKey(viewSha, ""), { sha256: viewSha, view: "", image: true });
    }
    const text = documentText(item, fields);
    wanted.set(vecKey(sha256Hex(text), TEXT_VIEW), {
      sha256: sha256Hex(text),
      view: TEXT_VIEW,
      image: false,
    });
  }
  const cached = new Set(
    (await store.cachedVectors(ek, [...wanted.values()])).map((c) => vecKey(c.sha256, c.view)),
  );
  const missing = [...wanted.entries()].filter(([k]) => !cached.has(k)).map(([, v]) => v);
  const fingerprint = sha256Hex(
    JSON.stringify({ changed: changed.sort(), gone, embedder: ek, rebuild: o.rebuild ?? false }),
  );
  return {
    images: missing.filter((m) => m.image).length,
    texts: missing.filter((m) => !m.image).length,
    fingerprint,
  };
}

async function refreshBatch(
  o: RefreshOptions,
  batch: SourceDocument[],
  known: Map<string, SourceRow>,
  stats: RefreshStats,
): Promise<void> {
  const { store, embedder, source, fields, tree } = o;
  const ek = embedderKey(embedder);
  const sources: SourceRow[] = [];
  const toWrite: {
    item: SourceDocument;
    sha256: string;
    text: string;
    textSha: string;
    views: { view: string; image: Uint8Array; sha256: string }[];
  }[] = [];

  const hashed = memoFor(store, source);
  for (const item of batch) {
    checkDocument(item, fields);
    const key = hashKey(tree, item);
    const memo = hashed.get(key);
    hashed.delete(key);
    const meta = documentMeta(item, fields);
    const was = known.get(item.path);
    const identical = (sha: string) => was !== undefined && was.sha256 === sha && was.meta === meta;
    // Touched but identical: only the stat changes, and the file need not be read again.
    if (memo !== undefined && identical(memo)) {
      sources.push({
        tree,
        path: item.path,
        size: item.size,
        mtimeMs: item.mtimeMs,
        sha256: memo,
        meta,
      });
      continue;
    }
    const loaded = await source.load(item);
    const sha256 = loaded.sha256 ?? memo ?? sha256Hex(loaded.bytes);
    sources.push({ tree, path: item.path, size: item.size, mtimeMs: item.mtimeMs, sha256, meta });
    if (identical(sha256)) continue;
    const text = documentText(item, fields);
    toWrite.push({
      item,
      sha256,
      text,
      textSha: sha256Hex(text),
      views: loaded.views.map((v) => ({ ...v, sha256: v.sha256 ?? sha256Hex(v.image) })),
    });
  }

  // Vectors by content: the cache first, the embedder only for what it has never seen.
  const wanted = new Map<
    string,
    { sha256: string; view: string; image?: Uint8Array; text?: string }
  >();
  for (const w of toWrite) {
    for (const v of w.views)
      wanted.set(vecKey(v.sha256, ""), { sha256: v.sha256, view: "", image: v.image });
    wanted.set(vecKey(w.textSha, TEXT_VIEW), { sha256: w.textSha, view: TEXT_VIEW, text: w.text });
  }
  const vectors = new Map<string, Float32Array>();
  for (const c of await store.cachedVectors(ek, [...wanted.values()])) {
    vectors.set(vecKey(c.sha256, c.view), c.vec);
  }
  const missing = [...wanted.entries()].filter(([k]) => !vectors.has(k)).map(([, v]) => v);
  const images = missing.filter((m) => m.image !== undefined);
  const texts = missing.filter((m) => m.text !== undefined);
  const [imageVecs, textVecs] = await Promise.allSettled([
    images.length > 0
      ? embedder.embedImages(images.map((m) => m.image as Uint8Array))
      : Promise.resolve([]),
    texts.length > 0
      ? embedder.embedTexts(texts.map((m) => m.text as string))
      : Promise.resolve([]),
  ]);
  if (imageVecs.status === "rejected") throw imageVecs.reason;
  if (textVecs.status === "rejected") throw textVecs.reason;
  const fresh: CachedVector[] = [
    ...images.map((m, i) => ({
      sha256: m.sha256,
      view: m.view,
      vec: imageVecs.value[i] as Float32Array,
    })),
    ...texts.map((m, i) => ({
      sha256: m.sha256,
      view: m.view,
      vec: textVecs.value[i] as Float32Array,
    })),
  ];
  stats.embeddedImages += images.length;
  stats.embeddedTexts += texts.length;
  if (fresh.length > 0) {
    await store.cacheVectors(ek, fresh);
    for (const f of fresh) vectors.set(vecKey(f.sha256, f.view), f.vec);
  }

  const rows: Row[] = toWrite.flatMap(({ item, sha256, text, textSha, views }) =>
    (views.length ? views : [{ view: "", sha256: undefined }]).map((v) => {
      return {
        key: `${tree}:${item.path}#${v.view}`,
        tree,
        id: item.id,
        uri: item.uri,
        path: item.path,
        sha256,
        view: v.view,
        text,
        fields: Object.fromEntries(
          Object.entries(item.fields ?? {}).filter(([, value]) => value !== undefined),
        ) as Row["fields"],
        imageVec: v.sha256 === undefined ? undefined : vectors.get(vecKey(v.sha256, "")),
        textVec: vectors.get(vecKey(textSha, TEXT_VIEW)),
      };
    }),
  );
  // Views can change with the content, so a rewritten file's old rows go first.
  await store.removePaths(
    tree,
    toWrite.map((w) => w.item.path),
  );
  await store.upsert(rows);
  await store.putSources(sources);
  stats.written += toWrite.length;
}
