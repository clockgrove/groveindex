/**
 * The search bench: runs the confirmed bars on the search that ships. The labelled library is
 * synced through GroveIndex's index contract (`syncSource`) into a local-backend index on a
 * `LanceStore` in a temporary folder, every words and look query is answered by that index's own
 * `find`, and the speed bars time those calls. The freshness bar times the check that `find` runs
 * first, alone: the engine's refresh of an unchanged folder.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { arch, availableParallelism, cpus, platform, tmpdir, totalmem } from "node:os";
import { extname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { type FindQuery, type Index, syncSource, toBase64 } from "../src/index.ts";
import { type Embedder, normalize } from "../src/embedder.ts";
import { embedderRecord } from "../src/indexer.ts";
import { SearchIndex } from "../src/find.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import type { Source, SourceDocument } from "../src/source.ts";
import type { Fields, FieldValue, Row, Store } from "../src/store.ts";
import { type Bar, passes } from "./bars.ts";
import type { ImageSource } from "./fetch.ts";
import {
  droppedQueries,
  KINDS,
  type Kind,
  type Label,
  type Manifest,
  type ManifestImage,
  type WrittenQuery,
  relevantOf,
  wordsLabelProblems,
} from "./manifest.ts";
import { mean, percentile, precisionAt5, recallAt10, reciprocalRank } from "./metrics.ts";

export interface BenchEntry {
  bar: string;
  measured: number;
  /** The bar as the decisions record states it, e.g. ">= 0.85". */
  target: string;
  pass: boolean;
  unit: "" | "ms";
  n: number;
  /** Speed bars count only on the reference box. */
  reference?: boolean;
}

export interface Machine {
  platform: string;
  arch: string;
  cpu: string;
  threads: number;
  memoryGb: number;
  node: string;
  /** True on a box with the reference 24 threads. */
  referenceBox: boolean;
}

/**
 * Where the time of one `syncSource` of the labelled library went: embedding images, embedding
 * card texts, writing to the store (rows, sources, the vector cache, the optimize), and the rest
 * (lock, listing, reading and hashing files).
 */
export interface IndexingSplit {
  images: number;
  totalMs: number;
  perImageMs: number;
  embedImagesMs: number;
  embedTextsMs: number;
  writeMs: number;
  otherMs: number;
  /** What the embedder was asked for: images and distinct card texts. */
  embeddedImages: number;
  embeddedTexts: number;
}

export interface BenchReport {
  entries: BenchEntry[];
  machine: Machine;
  /** The embedder that made the vectors; a scripted one never measures real look or words. */
  embedder: { id: string; revision: string; scripted: boolean };
  images: number;
  paddedTo: number;
  /** Written queries left out of the by-words score: fewer than `MIN_RELEVANT` judged relevant. */
  dropped: { id: string; text: string; relevant: number }[];
  indexing: IndexingSplit;
  /**
   * Recall at 10 and mean reciprocal rank by kind, in `KINDS` order: by look over the kind's look
   * queries, by words over its written queries not dropped, on the shipped find. A kind with no
   * queries reports n 0 and 0.
   */
  perKind: { kind: Kind; look: KindScore; words: KindScore }[];
}

export interface KindScore {
  n: number;
  recall10: number;
  mrr: number;
}

export interface BenchOptions {
  manifest: Manifest;
  source: ImageSource;
  embedder: Embedder;
  bars: Map<string, Bar>;
  padTo?: number;
  /** Count of timed queries per speed measure. */
  timedQueries?: number;
  freshnessFiles?: number;
  /**
   * Accept relevance judged by the offline scripted judge: the fixture run and tests only. The
   * real manifest's judgements must come from a model shown the image.
   */
  scriptedJudgements?: boolean;
}

export function machine(): Machine {
  const threads = availableParallelism();
  return {
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    threads,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    node: process.version,
    referenceBox: threads >= 24,
  };
}

/** Time spent in each part of the measured calls, added up as they run. */
export interface Timings {
  embedImagesMs: number;
  embedTextsMs: number;
  writeMs: number;
  embeddedImages: number;
  embeddedTexts: number;
}

const newTimings = (): Timings => ({
  embedImagesMs: 0,
  embedTextsMs: 0,
  writeMs: 0,
  embeddedImages: 0,
  embeddedTexts: 0,
});

/** The embedder as given, its two calls timed. */
function timedEmbedder(e: Embedder, t: Timings): Embedder {
  return {
    id: e.id,
    revision: e.revision,
    dimension: e.dimension,
    ...(e.paid !== undefined && { paid: e.paid }),
    ...(e.match && { match: e.match }),
    ...(e.embedImages && {
      async embedImages(images: Uint8Array[]) {
        const t0 = performance.now();
        try {
          return await (e.embedImages as NonNullable<Embedder["embedImages"]>)(images);
        } finally {
          t.embedImagesMs += performance.now() - t0;
          t.embeddedImages += images.length;
        }
      },
    }),
    async embedTexts(texts) {
      const t0 = performance.now();
      try {
        return await e.embedTexts(texts);
      } finally {
        t.embedTextsMs += performance.now() - t0;
        t.embeddedTexts += texts.length;
      }
    },
  };
}

const WRITES = new Set<string | symbol>([
  "recordEmbedder",
  "upsert",
  "remove",
  "removePaths",
  "recordBuiltFrom",
  "putSources",
  "removeSources",
  "cacheVectors",
  "reset",
  "resetTree",
  "optimize",
]);

/** The store as given, every write timed. */
function timedStore(store: Store, t: Timings): Store {
  return new Proxy(store, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      if (!WRITES.has(prop)) return v.bind(target);
      return async (...args: unknown[]) => {
        const t0 = performance.now();
        try {
          return await v.apply(target, args);
        } finally {
          t.writeMs += performance.now() - t0;
        }
      };
    },
  });
}

/** The fields of every bench collection. */
export const BENCH_FIELDS = {
  kind: "string",
  group: "string",
  tags: "strings",
} as const satisfies Fields;

/** The bench's folder: one `LanceStore` (`store/`) and the work trees it indexes. */
export interface Bench {
  root: string;
  /** The store folder: it holds the tables and `write.lock`. */
  dir: string;
  store: Store;
  embedder: Embedder;
  timings: Timings;
  close(): Promise<void>;
}

/** A temporary folder with an empty `LanceStore`, the embedder and store timed. */
export async function openBench(embedder: Embedder): Promise<Bench> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "bench-")));
  const dir = join(root, "store");
  const timings = newTimings();
  const lance = await LanceStore.open(dir, {
    embedders: [embedderRecord(embedder)],
    fields: BENCH_FIELDS,
  });
  return {
    root,
    dir,
    store: timedStore(lance, timings),
    embedder: timedEmbedder(embedder, timings),
    timings,
    async close() {
      // The upkeep may still be writing.
      await lance.rest();
      lance.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** One work tree of the bench: its folder, its source, and the index of it. */
export interface BenchTree {
  worktree: string;
  collection: string;
  index: Index;
  source: Source;
  store: Store;
  embedder: Embedder;
  /** The ids of the images; a hit with another id (a freshness file) is not one of them. */
  imageIds: Set<string>;
}

interface Listed {
  path: string;
  id: string;
  uri: string;
  text?: string;
  fields?: Record<string, FieldValue>;
}

/**
 * A folder source, listed with a stat per file and loaded from disk: the images with their labels
 * as fields, and every file under `folder` as a document with no image view, which the freshness
 * check stats but which adds no image.
 */
function folderSource(
  worktree: string,
  collection: string,
  images: Map<string, Listed>,
  folder?: string,
): Source {
  return {
    async list() {
      const docs: SourceDocument[] = [];
      for (const [path, item] of images) {
        const s = statSync(join(worktree, path));
        docs.push({ ...item, version: `${s.size}:${s.mtimeMs}` });
      }
      if (folder !== undefined) {
        const abs = join(worktree, folder);
        let names: string[];
        try {
          names = readdirSync(abs).sort();
        } catch {
          names = [];
        }
        for (const name of names) {
          const path = folder === "" ? name : `${folder}/${name}`;
          const s = statSync(join(abs, name));
          if (!s.isFile()) continue;
          docs.push({
            path,
            id: path,
            uri: `bench://${collection}/${path}`,
            version: `${s.size}:${s.mtimeMs}`,
            text: "freshness file",
            fields: {},
          });
        }
      }
      return docs;
    },
    async load(doc) {
      const bytes = new Uint8Array(await readFile(join(worktree, doc.path)));
      return { bytes, views: images.has(doc.path) ? [{ view: "", image: bytes }] : [] };
    },
    head: async () => "bench",
  };
}

/**
 * Writes `images` into a new work tree `<root>/<name>` and opens an index of it, collection
 * `name`, in the bench's store. Each image carries its label's kind and group as fields and
 * tags; with `cardText` its written card text is its text.
 */
export async function benchTree(
  bench: Bench,
  o: {
    name: string;
    images: ManifestImage[];
    labels: Label[];
    source: ImageSource;
    cardText: boolean;
    /** A folder inside the work tree whose files the source lists too (freshness files). */
    folder?: string;
    /** False when the work tree already holds the images (an index rebuilt from it). */
    write?: boolean;
    /** The collection's name when it is not the work tree's name. */
    collection?: string;
  },
): Promise<BenchTree> {
  const worktree = join(bench.root, o.name);
  const collection = o.collection ?? o.name;
  await mkdir(worktree, { recursive: true });
  const label = new Map(o.labels.map((l) => [l.image, l]));
  const items = new Map<string, Listed>();
  for (const image of o.images) {
    const l = label.get(image.id);
    if (!l) throw new Error(`image ${image.id} has no label`);
    const path = `${image.id}${extname(image.file)}`;
    if (o.write !== false) await writeFile(join(worktree, path), await o.source.bytes(image));
    items.set(path, {
      path,
      id: image.id,
      uri: `bench://${collection}/${image.id}`,
      fields: { kind: l.kind, group: l.group, tags: [l.kind, l.group] },
      ...(o.cardText && { text: image.card?.text ?? "" }),
    });
  }
  const source = folderSource(worktree, collection, items, o.folder);
  const index = await LocalIndex.open({
    dir: bench.dir,
    collection,
    embedder: bench.embedder,
    fields: BENCH_FIELDS,
    store: bench.store,
    source,
  });
  return {
    worktree,
    collection,
    index,
    source,
    store: bench.store,
    embedder: bench.embedder,
    imageIds: new Set(o.images.map((i) => i.id)),
  };
}

/** The index's find over one bench tree; the image ids it returns, best first. */
export async function find(tree: BenchTree, q: FindQuery): Promise<string[]> {
  const r = await tree.index.find(q);
  return r.hits.map((h) => h.id).filter((id) => tree.imageIds.has(id));
}

/** The rankings the bench scores by words, each a list of image ids, best first. */
export const RANKINGS = ["image-vector", "card-text-vector", "full-text", "fused"] as const;
export type Ranking = (typeof RANKINGS)[number];

const SIGNALS = {
  "image-vector": "words-image",
  "card-text-vector": "words-text",
  "full-text": "words-fulltext",
} as const;

/**
 * The top `depth` of every ranking the bench scores, for one written query: the find's three
 * rankings (image vector, card-text vector, full text), read off the signals one find over the
 * whole tree reports, and the find itself, which fuses them. The relevance pool is taken from
 * these, so it favours none of them.
 */
export async function rankingsFor(
  tree: BenchTree,
  text: string,
  depth: number,
): Promise<Record<Ranking, string[]>> {
  const all = await tree.index.find({ words: text, limit: Math.max(1, tree.imageIds.size) });
  const ranked = (signal: (typeof SIGNALS)[keyof typeof SIGNALS]): string[] =>
    all.hits
      .flatMap((h) => {
        const s = h.signals.find((x) => x.signal === signal);
        return s !== undefined && tree.imageIds.has(h.id) ? [{ id: h.id, rank: s.rank }] : [];
      })
      .sort((a, b) => a.rank - b.rank)
      .map((x) => x.id)
      .slice(0, depth);
  return {
    "image-vector": ranked(SIGNALS["image-vector"]),
    "card-text-vector": ranked(SIGNALS["card-text-vector"]),
    "full-text": ranked(SIGNALS["full-text"]),
    fused: await find(tree, { words: text, limit: depth }),
  };
}

/** Small deterministic generator for padding rows. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const VOCAB = [
  "stone",
  "wood",
  "gold",
  "red",
  "blue",
  "river",
  "bridge",
  "chart",
  "forest",
  "ruin",
];

const paddingKey = (collection: string, i: number): string => `${collection}:pad-${i}#`;

/** Rows standing in for the rest of the documents: in the collection searched, not under test. */
function paddingRows(
  count: number,
  dimension: number,
  collection: string,
  embedderId: string,
): Row[] {
  const rand = prng(42);
  const rows: Row[] = [];
  for (let i = 0; i < count; i++) {
    const unit = (): Float32Array =>
      normalize(Float32Array.from({ length: dimension }, () => rand() - 0.5));
    rows.push({
      key: paddingKey(collection, i),
      tree: collection,
      id: `pad-${i}`,
      uri: `bench://${collection}/pad-${i}`,
      path: `pad-${i}`,
      sha256: `pad-${i}`,
      view: "",
      viewKind: "image",
      text: `${VOCAB[i % 10]} ${VOCAB[(i * 7) % 10]} padding ${i}`,
      fields: { kind: "pad", group: "pad", tags: [] },
      vectors: { [embedderId]: unit() },
    });
  }
  return rows;
}

const round = (ms: number): number => Math.round(ms * 1000) / 1000;

export async function precisionScores(
  manifest: Manifest,
  rank: (q: WrittenQuery) => Promise<string[]>,
): Promise<number[]> {
  const dropped = new Set(droppedQueries(manifest).map((q) => q.id));
  const scores: number[] = [];
  for (const q of manifest.writtenQueries) {
    if (!dropped.has(q.id)) scores.push(precisionAt5(await rank(q), relevantOf(q)));
  }
  return scores;
}

export async function runBench(o: BenchOptions): Promise<BenchReport> {
  const { manifest, embedder } = o;
  const padTo = o.padTo ?? 10_000;
  const timed = o.timedQueries ?? 50;
  // By words reads only judged relevance: refuse a manifest whose labels are rule-made, unjudged,
  // scripted outside the fixture, or pooled by another embedder than the one scored here.
  const labelProblems = wordsLabelProblems(manifest, {
    embedder,
    scriptedJudgements: o.scriptedJudgements === true,
  });
  if (labelProblems.length > 0)
    throw new Error(
      `the written queries cannot be scored by words:\n${labelProblems.slice(0, 10).join("\n")}`,
    );
  const labelOf = new Map<string, Label>(manifest.labels.map((l) => [l.image, l]));
  for (const id of manifest.lookQueries) {
    if (!labelOf.has(id)) throw new Error(`look query ${id} has no label`);
  }
  const dropped = droppedQueries(manifest);
  const droppedIds = new Set(dropped.map((q) => q.id));
  const entries: BenchEntry[] = [];
  const mach = machine();
  const entry = (id: string, measured: number, n: number, speed = false) => {
    const bar = o.bars.get(id);
    if (!bar) throw new Error(`bar ${id} is not in the decisions record`);
    const e: BenchEntry = {
      bar: id,
      measured: round(measured),
      target: `${bar.op} ${bar.value}${bar.unit === "ms" ? " ms" : ""}`,
      pass: passes(bar, measured),
      unit: bar.unit,
      n,
    };
    if (speed) e.reference = mach.referenceBox;
    entries.push(e);
  };

  const bench = await openBench(embedder);
  let rebuilt: Bench | undefined;
  let lookBench: Bench | undefined;
  let freshBench: Bench | undefined;
  try {
    // Sync the labelled library through the index contract, timed as it runs.
    const t = bench.timings;
    const before = { ...t };
    const words = await benchTree(bench, {
      name: "bench",
      images: manifest.images,
      labels: manifest.labels,
      source: o.source,
      cardText: true,
      folder: "fresh",
    });
    const t0 = performance.now();
    await syncSource(words.index, words.source);
    const totalMs = performance.now() - t0;
    const images = manifest.images.length;
    const embedImagesMs = t.embedImagesMs - before.embedImagesMs;
    const embedTextsMs = t.embedTextsMs - before.embedTextsMs;
    const writeMs = t.writeMs - before.writeMs;
    const indexing: IndexingSplit = {
      images,
      totalMs: round(totalMs),
      perImageMs: round(totalMs / Math.max(1, images)),
      embedImagesMs: round(embedImagesMs),
      embedTextsMs: round(embedTextsMs),
      writeMs: round(writeMs),
      otherMs: round(totalMs - embedImagesMs - embedTextsMs - writeMs),
      embeddedImages: t.embeddedImages - before.embeddedImages,
      embeddedTexts: t.embeddedTexts - before.embeddedTexts,
    };

    // By look: the labelled library again, in a store of its own so that the speed bars below time
    // a store of exactly padTo rows. Each query is a find like the image's id; the query image is
    // left out of its own results.
    lookBench = await openBench(embedder);
    const lookTree = await benchTree(lookBench, {
      name: "bench-look",
      images: manifest.images,
      labels: manifest.labels,
      source: o.source,
      cardText: false,
    });
    await syncSource(lookTree.index, lookTree.source);
    const shareKind: number[] = [];
    const looks = new Map<Kind, { recall: number[]; mrr: number[] }>(
      KINDS.map((k) => [k, { recall: [], mrr: [] }]),
    );
    for (const id of manifest.lookQueries) {
      const l = labelOf.get(id) as Label;
      const ranked = (await find(lookTree, { like: { id }, limit: 11 })).filter((n) => n !== id);
      const top5 = ranked.slice(0, 5);
      shareKind.push(top5.filter((n) => labelOf.get(n)?.kind === l.kind).length >= 3 ? 1 : 0);
      // Relevant: the other images of the same kind and group.
      const relevant = manifest.labels
        .filter((x) => x.image !== id && x.kind === l.kind && x.group === l.group)
        .map((x) => x.image);
      if (relevant.length > 0) {
        looks.get(l.kind)?.recall.push(recallAt10(ranked, relevant));
        looks.get(l.kind)?.mrr.push(reciprocalRank(ranked, relevant));
      }
    }
    const allRecall = KINDS.flatMap((k) => looks.get(k)?.recall ?? []);
    const pixelRecall = looks.get("pixel-art")?.recall ?? [];
    entry("look-category", mean(shareKind), shareKind.length);
    entry("look-recall10", mean(allRecall), allRecall.length);
    entry("look-pixel16", mean(pixelRecall), pixelRecall.length);
    await lookBench.close();
    lookBench = undefined;

    // By words: the image-vector ranking alone, and the find.
    const imgP = await precisionScores(
      manifest,
      async (q) => (await rankingsFor(words, q.text, 5))["image-vector"],
    );
    const shipP = await precisionScores(manifest, (q) => find(words, { words: q.text, limit: 5 }));
    entry("words-image-p5", mean(imgP), imgP.length);
    entry("words-shipped-p5", mean(shipP), shipP.length);
    const wordScores = new Map<Kind, { recall: number[]; mrr: number[] }>(
      KINDS.map((k) => [k, { recall: [], mrr: [] }]),
    );
    for (const q of manifest.writtenQueries) {
      if (droppedIds.has(q.id)) continue;
      const top = await find(words, { words: q.text, limit: 10 });
      wordScores.get(q.kind)?.recall.push(recallAt10(top, relevantOf(q)));
      wordScores.get(q.kind)?.mrr.push(reciprocalRank(top, relevantOf(q)));
    }
    const perKind = KINDS.map((kind) => {
      const look = looks.get(kind) as { recall: number[]; mrr: number[] };
      const w = wordScores.get(kind) as { recall: number[]; mrr: number[] };
      return {
        kind,
        look: {
          n: look.recall.length,
          recall10: round(mean(look.recall)),
          mrr: round(mean(look.mrr)),
        },
        words: { n: w.recall.length, recall10: round(mean(w.recall)), mrr: round(mean(w.mrr)) },
      };
    });

    // Filters return only matching documents; an index rebuilt from the same source answers
    // identically. Both ranked by the first image's look.
    rebuilt = await openBench(embedder);
    const again = await benchTree(
      { ...rebuilt, root: bench.root },
      {
        name: "bench",
        images: manifest.images,
        labels: manifest.labels,
        source: o.source,
        cardText: true,
        folder: "fresh",
        write: false,
      },
    );
    await syncSource(again.index, again.source);
    const kinds = [...new Set(manifest.labels.map((l) => l.kind))];
    const kindOf = new Map(manifest.labels.map((l) => [l.image, l.kind]));
    const first = manifest.images[0];
    let checks = 0;
    let good = 0;
    for (const kind of first ? kinds : []) {
      for (const op of ["=", "!="] as const) {
        checks++;
        const q: FindQuery = {
          like: { id: (first as ManifestImage).id },
          where: [`kind${op}${kind}`],
          limit: 1000,
        };
        const hits = await find(words, q);
        const same = await find(again, q);
        const matches = (id: string) =>
          op === "=" ? kindOf.get(id) === kind : kindOf.get(id) !== kind;
        const expected = manifest.images.filter((i) => matches(i.id)).length;
        if (
          hits.every(matches) &&
          JSON.stringify(hits) === JSON.stringify(same) &&
          hits.length === expected
        )
          good++;
      }
    }
    entry("filters-rebuild", checks === 0 ? 0 : good / checks, checks);
    await rebuilt.close();
    rebuilt = undefined;

    // Speed: pad the labelled collection to padTo rows, then time the find, which checks
    // freshness before it answers.
    // The speed bars are set on a store of padTo rows: the timed finds search that and no more.
    // Each image is a document of an image row and a text row.
    const rowsIn = async (): Promise<number> =>
      (await bench.store.query({ limit: Number.MAX_SAFE_INTEGER })).length;
    const synced = await rowsIn();
    const padCount = Math.max(0, padTo - synced);
    await bench.store.upsert(
      paddingRows(padCount, embedder.dimension, words.collection, embedder.id),
    );
    await bench.store.optimize();
    const stored = await rowsIn();
    if (stored !== Math.max(padTo, synced))
      throw new Error(`the timed store holds ${stored} rows, not ${Math.max(padTo, synced)}`);
    const queries = manifest.writtenQueries.map((q) => q.text);
    const textMs: number[] = [];
    for (let i = 0; i < timed; i++) {
      const t1 = performance.now();
      await find(words, { words: queries[i % queries.length] ?? "image", limit: 10 });
      textMs.push(performance.now() - t1);
    }
    const imageMs: number[] = [];
    if (first) {
      const image = toBase64(await o.source.bytes(first));
      for (let i = 0; i < timed; i++) {
        const t1 = performance.now();
        await find(words, { like: { image }, limit: 10 });
        imageMs.push(performance.now() - t1);
      }
    }

    // Freshness files: unchanged files the source lists beside the images. The search over
    // padTo documents stats them with the images; the freshness bar checks them alone, in a
    // collection of their own. As many padding rows go as the files add.
    const count = o.freshnessFiles ?? 2000;
    const freshDir = join(words.worktree, "fresh");
    await mkdir(freshDir, { recursive: true });
    const when = new Date(1_700_000_000_000);
    for (let i = 0; i < count; i++) {
      const f = join(freshDir, `f${i}.png`);
      await writeFile(f, `file ${i}`);
      await utimes(f, when, when);
    }
    await syncSource(words.index, words.source, { batch: Math.max(1, count) });
    const added = (await rowsIn()) - stored;
    const removing = Math.min(added, padCount);
    await bench.store.remove(
      Array.from({ length: removing }, (_, i) => paddingKey(words.collection, i)),
    );
    await bench.store.optimize();
    const expected = stored + added - removing;
    const grown = await rowsIn();
    if (grown !== expected)
      throw new Error(`the store holds ${grown} rows with the freshness files, not ${expected}`);
    const freshMs: number[] = [];
    for (let i = 0; i < timed; i++) {
      const t1 = performance.now();
      await find(words, { words: queries[i % queries.length] ?? "image", limit: 10 });
      freshMs.push(performance.now() - t1);
    }
    entry("text-query-p95", percentile(textMs, 0.95), textMs.length, true);
    entry("image-query-p95", percentile(imageMs, 0.95), imageMs.length, true);
    entry("search-10k", Math.max(...freshMs), freshMs.length, true);
    entry("indexing", indexing.perImageMs, images, true);

    // Freshness: no changes, many files, the index's own check on a find.
    freshBench = await openBench(embedder);
    const files = await benchTree(
      { ...freshBench, root: bench.root },
      {
        name: join("bench", "fresh"),
        collection: "bench-files",
        images: [],
        labels: [],
        source: o.source,
        cardText: false,
        folder: "",
      },
    );
    await syncSource(files.index, files.source, { batch: Math.max(1, count) });
    // The bar times the check a find runs before it answers, alone: the engine's refresh over the
    // same store, collection and source, with no query after it. Its own result must show the
    // unchanged folder needed nothing written or removed.
    const check = await SearchIndex.open({
      dir: freshBench.dir,
      embedder,
      source: files.source,
      fields: BENCH_FIELDS,
      tree: files.collection,
      store: freshBench.store,
    });
    const t2 = performance.now();
    const checked = await check.refresh();
    const ms = performance.now() - t2;
    if (!checked.fresh || checked.stats === undefined)
      throw new Error("the freshness check could not take the write lock");
    if (checked.stats.written !== 0 || checked.stats.removed !== 0)
      throw new Error("the freshness check saw changes in an unchanged folder");
    entry("freshness-2000", ms, count, true);

    const embedderInfo = {
      id: embedder.id,
      revision: embedder.revision,
      scripted: embedder.id.startsWith("scripted"),
    };
    return {
      entries,
      machine: mach,
      embedder: embedderInfo,
      images,
      paddedTo: padTo,
      dropped: dropped.map((q) => ({ id: q.id, text: q.text, relevant: relevantOf(q).length })),
      indexing,
      perKind,
    };
  } finally {
    if (freshBench) await freshBench.close();
    if (rebuilt) await rebuilt.close();
    if (lookBench) await lookBench.close();
    await bench.close();
  }
}

/**
 * The bars a run missed that count on this machine: every quality bar, and a speed bar only on the
 * reference box (a speed entry off it carries `reference: false`).
 */
export function missedBars(r: BenchReport): BenchEntry[] {
  return r.entries.filter((e) => !e.pass && e.reference !== false);
}

/** One JSON line per bar, the per-kind scores, then the dropped written queries, the indexing split and the machine. */
export function formatReport(r: BenchReport): string[] {
  return [
    ...r.entries.map((e) => JSON.stringify(e)),
    JSON.stringify({ perKind: r.perKind }),
    JSON.stringify({ dropped: r.dropped }),
    JSON.stringify({ indexing: r.indexing }),
    JSON.stringify({
      embedder: r.embedder,
      machine: r.machine,
      images: r.images,
      paddedTo: r.paddedTo,
    }),
  ];
}
