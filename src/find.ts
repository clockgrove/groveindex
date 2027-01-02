import { SecretRemoval } from "./remove-secrets.ts";
/**
 * The search index of one tree: fresh before every query
 * unless another process holds the write lock, in which case the query answers at once from the
 * current table with `fresh: false` and writes nothing.
 */
import { checkDeadline } from "./deadline.ts";
import { cosine, cacheKey, type Embedder, indexedInputs, paidWords } from "./embedder.ts";
import { phraseWords, tellingWords } from "./common-words.ts";
import { GroveIndexError } from "./errors.ts";
import { notIndexed } from "./example-diagnostics.ts";
import { mixByScores, type MixList } from "./mix.ts";
import { rankedInputs, type signalOrder, vectorShares } from "./signals.ts";
import { MODEL_MANIFEST } from "./model-manifest.ts";
import { modalityOf, queryText, TEXT_KINDS } from "./portable.ts";
import {
  embedderKey,
  embedderRecord,
  widenedRecords,
  heardBy,
  pendingWork,
  recordQueryTerms,
  refreshTree,
  type PendingWork,
  type RefreshStats,
  isDocumentTextRow,
  viewKey,
} from "./indexer.ts";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import { findOutliers, type Member, type RankedMember } from "./outliers.ts";
import {
  DEFAULT_ORIGIN,
  originOf,
  sha256Hex,
  type Anchor,
  type Source,
  type ViewKind,
  PUSH_ORIGIN,
} from "./source.ts";
import type { IndexStatus } from "./contract/status.ts";
import { privateFolder } from "./durable.ts";
import { gated, heardOtherwise, type Transcriber } from "./transcriber.ts";
import { lock as lockFolder, tryLock } from "./ledger-lock.ts";
import { numbered, readForWrite, tended, writeBatch } from "./store.ts";
import { embedding, staged } from "./telemetry.ts";
import type {
  BuiltFrom,
  EmbedderRecord,
  Fields,
  FilterTerm,
  Hit,
  Row,
  RowName,
  StoredRow,
  Store,
  StoreQuery,
} from "./store.ts";
import { checkTerms, meetsOrder, parseWhere, versionOrder } from "./where.ts";

/** Reciprocal Rank Fusion's constant. */
export const RRF_K = 60;

export interface FindOptions {
  /**
   * A words query: fused image-vector, text-vector and full-text rankings; under a paid embedder
   * the full text alone, since a query embeds nothing.
   */
  words?: string;
  /** Documents like this one: a stored document by `id` or `uri`, or an image's bytes. */
  like?: { id: string } | { uri: string } | { image: Uint8Array };
  /** `field=value`, `!=`, `<`, `>`, `<=`, `>=` terms, all of which must match. */
  where?: string | string[];
  /** Structured terms, checked against the declaration; all must match with `where`. */
  filter?: FilterTerm[];
  /** Search every tree in the store, not only this one. */
  allTrees?: boolean;
  limit?: number;
  /** Embed the query with a paid embedder too, which sends it to that service. */
  embedQuery?: boolean;
}

export interface FindHit {
  id: string;
  uri: string;
  rank: number;
  score: number;
  path: string;
  view: string;
  /** The best view's kind. */
  media: ViewKind;
  /** Where in the document the best view lies. */
  anchor?: Anchor;
  fields: Row["fields"];
  text?: string;
}

export interface FindResult {
  hits: FindHit[];
  /** Every index searched was fresh. */
  fresh: boolean;
  /** The last index searched's: the shared store's when one is given. */
  builtFrom: BuiltFrom | undefined;
  /** Each index searched, in order. */
  stores: { tree: string; fresh: boolean; builtFrom: BuiltFrom | null }[];
}

export const documentOf = (h: { row: Pick<Row, "tree" | "id"> }): string =>
  `${h.row.tree}\0${h.row.id}`;

/** Whether a row was read whole, and not only named by a ranking. */
const isRead = (row: StoredRow) => row.sha256 !== undefined;

/** These rows read whole, in their order, without those that are gone or left the filter since. */
export async function readRows(
  asked: Searched[],
  rows: StoredRow[],
  fields: Fields,
  o: { searchText?: boolean } = {},
): Promise<(StoredRow | undefined)[]> {
  const read = new Map<string, StoredRow>();
  for (const s of asked) {
    const left = rows.filter((row) => !isRead(row) && !read.has(row.key));
    if (!left.length) break;
    for (const row of await named(s, left, fields, o)) read.set(row.key, row);
  }
  return rows.map((row) => (isRead(row) ? row : read.get(row.key)));
}

/** The kind of the first view of the documents whose own text row is among these, by `viewOf`. */
async function firstViews(stores: Store[], rows: StoredRow[]) {
  const kinds = new Map<string, Row["viewKind"]>();
  let left = rows.filter(isDocumentTextRow);
  for (const store of stores) {
    for (const [tree, some] of Map.groupBy(left, (row) => row.tree)) {
      checkDeadline();
      const found = await store.query({
        filter: [
          { field: "tree", op: "=", value: tree },
          { field: "id", op: "in", value: some.map((row) => row.id) },
          { field: "view", op: "in", value: [...new Set(some.map((row) => row.view))] },
        ],
        names: true,
        limit: Number.MAX_SAFE_INTEGER,
      });
      for (const { row } of found)
        if (!isDocumentTextRow(row) && !kinds.has(viewOf(row)))
          kinds.set(viewOf(row), row.viewKind);
    }
    left = left.filter((row) => !kinds.has(viewOf(row)));
    if (!left.length) break;
  }
  return kinds;
}
const viewOf = (row: Pick<Row, "tree" | "id" | "view">) => `${documentOf({ row })}\0${row.view}`;

/**
 * The row each hit answers at, read whole; undefined for one that is gone or left the filter since
 * it was ranked. A document's own text row is named after its first view; the hit takes that
 * view's kind as its media, and no anchor, since the whole text matched.
 */
export async function hitRows(
  asked: Searched[],
  rows: StoredRow[],
  fields: Fields,
  o: { searchText?: boolean } = {},
): Promise<(StoredRow | undefined)[]> {
  // A document's first view is read with the rows, by the key it nearly always has.
  const texts = rows.filter(isDocumentTextRow);
  const views = texts.map(({ sha256: _, ...row }) => ({ ...row, key: viewKey(row) }) as StoredRow);
  const all = await readRows(asked, [...rows, ...views], fields, o);
  const kinds = new Map<string, Row["viewKind"]>();
  for (const row of all.splice(rows.length))
    if (row && !isDocumentTextRow(row)) kinds.set(viewOf(row), row.viewKind);
  // It has another key, or the filter leaves it out.
  const unknown = texts.filter((row) => !kinds.has(viewOf(row)));
  const stores = asked.map((s) => s.store);
  for (const [view, kind] of await firstViews(stores, unknown)) kinds.set(view, kind);
  return all.map((row) => {
    const viewKind = row && isDocumentTextRow(row) ? kinds.get(viewOf(row)) : undefined;
    return viewKind ? { ...(row as StoredRow), viewKind } : row;
  });
}

/**
 * Keeps each document's first row, in the order given: its best view in that ranking. When that
 * row is the document's own text row, a later view of the document scoring the same takes its
 * place, since it names where the text matched.
 */
export function bestViewPerDocument(hits: Hit[]): Hit[] {
  const kept = new Map<string, Hit>();
  for (const h of hits) {
    const doc = documentOf(h);
    const had = kept.get(doc);
    if (!had) kept.set(doc, h);
    else if (isDocumentTextRow(had.row) && !isDocumentTextRow(h.row) && h.score === had.score)
      kept.set(doc, h);
  }
  return [...kept.values()];
}

/** The index of the `words-fulltext` ranking, -1 when there is none. */
export const fullTextAt = (rankings: { signal: string }[]): number =>
  rankings.findIndex((r) => r.signal === "words-fulltext");

/**
 * Reciprocal Rank Fusion over documents: each list is first cut to one row per document, its
 * best view there, and a document scores Σ 1 / (k + rank), rank from 1. A document keeps the
 * view of its best rank, earlier lists winning ties, so with the image-vector list first a
 * multi-view document answers at the view that looks most like the words. On a tie of rank a
 * text-bearing view replaces an image view, and any real view replaces the document's own
 * text row, so a hit names the page, section or moment that matched; and where the words occur
 * literally in one of its views (a transcript segment, a section, a page) and the list at index
 * `fullText` ranks the document at least as high as any other list, that list names the view,
 * since it locates the moment.
 */
export function rrf(lists: Hit[][], k = RRF_K, fullText = -1): Hit[] {
  return fuseRows(lists, k, fullText);
}

function fuseRows(lists: Hit[][], k: number, fullText: number, inputs?: Hit[][]): Hit[] {
  const fused = new Map<string, { row: StoredRow; score: number; best: number; exact: boolean }>();
  lists.forEach((list, at) => {
    bestViewPerDocument(list).forEach((h, i) => {
      const exact =
        at === fullText && !isDocumentTextRow(h.row) && modalityOf(h.row.viewKind) === "text";
      const doc = documentOf(h);
      const had = fused.get(doc);
      const add = inputs ? 0 : 1 / (k + i + 1);
      if (!had) fused.set(doc, { row: h.row, score: add, best: i, exact });
      else {
        had.score += add;
        const better =
          i < had.best ||
          (i === had.best &&
            !isDocumentTextRow(h.row) &&
            ((had.row.viewKind === "image" && modalityOf(h.row.viewKind) === "text") ||
              isDocumentTextRow(had.row)));
        if (exact && i <= had.best) Object.assign(had, { row: h.row, best: i, exact: true });
        else if (better && (!had.exact || i < had.best))
          Object.assign(had, { row: h.row, best: i, exact: false });
      }
    });
  });
  // Original signal ranks locate the view. Only the input ranks contribute to the outer score.
  if (inputs) {
    for (const input of inputs) {
      input.forEach((hit, i) => {
        const entry = fused.get(documentOf(hit));
        if (entry) entry.score += 1 / (k + i + 1);
      });
    }
  }
  return [...fused.values()]
    .map(({ row, score }) => ({ row, score }))
    .sort(
      (a, b) => b.score - a.score || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0),
    );
}

/** An example's vector in one space; `example` is its position among the examples (default its place in the list). */
export interface ExampleVector {
  space: string;
  value: Float32Array;
  example?: number;
}

export interface QueryVectors {
  /**
   * The words embedded by each space that embeds queries, by space id. `NOTHING_HELD` for a space
   * the index holds nothing for: its rankings run and stay empty.
   */
  words?: Record<string, Float32Array>;
  examples?: ExampleVector[];
}

/** The signal a ranking carries. */
export type SignalName = (typeof signalOrder)[number];

/** One ranking: the store query and the signal, space and example it stands for. */
export interface Ranking {
  query: StoreQuery;
  signal: SignalName;
  space?: string;
  example?: number;
}

/** One store searched, with the filter its rows must match (its tree, the query's where terms). */
export interface Searched {
  tree?: string;
  store: Store;
  filter: FilterTerm[];
}

/** Each ranking's first pool: four times the limit, at least 100. */
export const poolFor = (limit: number): number => Math.max(4 * limit, 100);

/** In place of a vector: the index holds nothing that this space would find. */
export const NOTHING_HELD = new Float32Array(0);

function wordRankings(space: Embedder, spaces: Embedder[]) {
  const takes = indexedInputs(space, spaces);
  return rankedInputs
    .filter((input) => takes.includes(input))
    .map((input) => ({
      signal: `words-${input}` as const,
      kinds: input === "text" ? [...TEXT_KINDS] : [input],
    }));
}

/** The kinds of rows a space's rankings of the words read. */
export const kindsRanked = (space: Embedder, spaces: Embedder[]): ViewKind[] =>
  wordRankings(space, spaces).flatMap(({ kinds }) => kinds);

/** Each space's words rankings in fusion order, then full text, then examples over images and audio. */
export function rankingsFor(
  spaces: Embedder[],
  words: string,
  vectors: QueryVectors,
  limit: number,
): Ranking[] {
  const rankings: Ranking[] = [];
  for (const space of spaces) {
    const value = vectors.words?.[space.id];
    if (!value) continue;
    const vector = { space: space.id, value };
    for (const { signal, kinds } of wordRankings(space, spaces)) {
      rankings.push({
        query: { vector, kinds: value === NOTHING_HELD ? [] : kinds, limit },
        signal,
        space: space.id,
      });
    }
  }
  if (words !== "") rankings.push({ query: { text: words, limit }, signal: "words-fulltext" });
  (vectors.examples ?? []).forEach((e, i) => {
    rankings.push({
      query: {
        vector: { space: e.space, value: e.value },
        kinds: e.value === NOTHING_HELD ? [] : ["image", "audio"],
        limit,
      },
      signal: "example",
      space: e.space,
      example: e.example ?? i,
    });
  });
  return rankings;
}

/** Seed every requested input, even those with no signals in the returned hits. */
export function fuseGroups<T>(
  rankings: { example?: number }[],
  inner: (positions: number[]) => T[],
  outer: (inputs: T[][]) => T[],
  requested = rankings,
): T[] {
  const groups = new Map<number | undefined, number[]>();
  for (const input of requested) groups.set(input.example, []);
  rankings.forEach((ranking, i) => groups.get(ranking.example)?.push(i));
  const inputs = [...groups.values()].map(inner);
  return inputs.length === 1 ? (inputs[0] as T[]) : outer(inputs);
}

/** What the mix of a words query's rankings needs beyond the rankings. */
export interface WordsMix {
  levels?: Map<string, number>;
  wordsOnly?: Set<string>;
  /** Each telling word's and quoted phrase's best keyword score alone, 0 when no passage holds it. */
  tops: number[];
  /** The index's spaces: a picture space's own match scale is read from here. */
  spaces?: Embedder[];
  /** The factor on the picture model's match odds; the model's own when absent. */
  pictureOdds?: number;
  /** Leave out the documents that only a ranking without a share found, but for its first. */
  shared?: boolean;
}

const MIX_KIND = new Map<SignalName, MixList["kind"]>([["words-fulltext", "keywords"]]);
for (const input of rankedInputs) MIX_KIND.set(`words-${input}`, vectorShares[input]);

const scaleOf = (spaces?: Embedder[], space?: string) =>
  spaces?.find((e) => e.id === space)?.match ??
  (space === MODEL_MANIFEST.id ? MODEL_MANIFEST.match : undefined);

async function pictureLevels(asked: Searched[], rankings: Ranking[], spaces: Embedder[]) {
  const levels = new Map<string, number>();
  if (!rankings.some((r) => r.signal === "words-text" && r.query.vector?.value.length))
    return levels;
  const queries = new Map<string, Float32Array>();
  for (const {
    signal,
    query: { vector },
  } of rankings) {
    if (
      MIX_KIND.get(signal) === "pictures" &&
      vector?.value.length &&
      scaleOf(spaces, vector.space)?.level !== undefined
    )
      queries.set(vector.space, vector.value);
  }
  await Promise.all(
    Array.from(queries, async ([space, words]) => {
      const samples = await Promise.all(
        asked.map(({ store, tree }) => store.pictureSample?.(space, tree) ?? []),
      );
      const pictures = samples.flat();
      if (pictures.length)
        levels.set(space, pictures.reduce((sum, v) => sum + cosine(words, v), 0) / pictures.length);
    }),
  );
  return levels;
}

/** A words query's rankings mixed by their scores (`mixByScores`), each document at its best passage. */
export function mixWords(lists: Hit[][], rankings: Ranking[], words: WordsMix): Hit[] {
  const rows = new Map<string, StoredRow>();
  const matchOf = (space?: string) => {
    const own = scaleOf(words.spaces, space);
    return own && { ...own, odds: words.pictureOdds ?? own.odds };
  };
  const mixed = mixByScores(
    lists.map((list, i) => {
      const { signal, space } = rankings[i] as Ranking;
      const kind = MIX_KIND.get(signal) as MixList["kind"];
      return {
        kind,
        space,
        level: space === undefined ? undefined : words.levels?.get(space),
        match: kind === "pictures" ? matchOf(space) : undefined,
        passages: list.map((hit) => {
          rows.set(hit.row.key, hit.row);
          return {
            key: hit.row.key,
            document: documentOf(hit),
            wordsOnly: words.wordsOnly?.has(hit.row.id),
            score: hit.score,
            whole: isDocumentTextRow(hit.row),
            text: modalityOf(hit.row.viewKind) === "text",
          };
        }),
      };
    }),
    words.tops,
    words.shared,
  );
  return mixed.map(({ key, score }) => ({ row: rows.get(key) as StoredRow, score }));
}

/** The text cut at the bounds of its words, also in a language written without spaces. */
const segments = (text: string): Intl.SegmentData[] => [
  ...new Intl.Segmenter(undefined, { granularity: "word" }).segment(text),
];

/** The words and quoted phrases a keyword search scores, each once. */
export function scoredWords(words: string): string[] {
  const { phrases, words: rest } = queryText(words);
  const single = segments(tellingWords(rest))
    .filter((part) => part.isWordLike)
    .map((part) => part.segment.toLowerCase());
  return [...new Set([...phrases.map((phrase) => `"${phrase}"`), ...single])];
}

/**
 * How many words a keyword search looks for: those it scores, each time they are given, and the
 * words of its quoted phrases. Never fewer than `scoredWords` has.
 */
export function countWords(words: string): number {
  const { phrases, words: rest } = queryText(words);
  return [...phrases.map(phraseWords), tellingWords(rest)]
    .flatMap(segments)
    .filter(({ segment }) => /[\p{L}\p{N}]/u.test(segment)).length;
}

/**
 * The rankings' first read together with one limit-1 read for each scored word, which gives
 * `tops`: each word's best keyword score in any passage the query may match, 0 when none holds
 * it. `from` starts `deepRankedLists`.
 */
export async function firstRead(
  asked: Searched[],
  rankings: Ranking[],
  words: string,
  fields: Fields,
  pool: number,
  spaces: Embedder[] = [],
) {
  const mixes = rankings.length > 1 && rankings.some((r) => r.signal === "words-fulltext");
  const scored = mixes ? scoredWords(words) : [];
  // A store that cannot tell a score alone ranks the words in the same pass over the rows.
  const alone = asked.every(
    (s) => s.store.topScore && !s.filter.some((t) => versionOrder(t, fields)),
  );
  const ranked = alone
    ? []
    : scored.map((text): Ranking => ({ query: { text, limit: 1 }, signal: "words-fulltext" }));
  const [lists, scores, levels] = await Promise.all([
    rankedLists(asked, [...rankings, ...ranked], fields),
    alone ? Promise.all(scored.map((text) => topScore(asked, text))) : undefined,
    pictureLevels(asked, rankings, spaces),
  ]);
  return {
    from: {
      lists: lists.slice(0, rankings.length),
      depths: rankings.map(() => pool),
      fetched: rankings.map((r) => r.query.limit),
    },
    levels,
    tops: scores ?? lists.slice(rankings.length).map((list) => list[0]?.score ?? 0),
  };
}

/** The best keyword score of these words in any of the stores. */
async function topScore(asked: Searched[], text: string): Promise<number> {
  const best = await Promise.all(
    asked.map(({ store, filter }) => staged("words", () => store.topScore!(text, filter))),
  );
  return Math.max(0, ...best);
}

/**
 * Two-level fusion: each input's own rankings fuse into one list (the words' rankings; each
 * example's), then those lists fuse with equal weight, so an input counts the same however many
 * signals it brings. A lone ranking keeps its raw scores.
 */
export function fuseInputs(
  lists: Hit[][],
  rankings: Ranking[],
  k = RRF_K,
  words?: WordsMix,
): Hit[] {
  return fuseGroups(
    rankings,
    (at) => {
      const picked = at.map((i) => lists[i] as Hit[]);
      const group = at.map((i) => rankings[i] as Ranking);
      if (picked.length === 1) return bestViewPerDocument(picked[0] as Hit[]);
      return words && group.every((r) => r.signal !== "example")
        ? mixWords(picked, group, words)
        : rrf(picked, k, fullTextAt(group));
    },
    (inputs) => fuseRows(lists, k, fullTextAt(rankings), inputs),
  );
}

/**
 * One ranking's answers from several stores, merged by the ranking's own score, best first; ties
 * keep the earlier store first. A single list is returned unchanged.
 */
export function mergeByScore(lists: Hit[][]): Hit[] {
  if (lists.length === 1) return lists[0] as Hit[];
  return lists.flat().sort((a, b) => b.score - a.score);
}

const PAGE_SIZE = 256;

async function* scan(
  store: Store,
  filter: FilterTerm[],
  o: { vectors?: boolean; searchText?: boolean } = {},
): AsyncIterable<Hit[]> {
  checkDeadline();
  if (store.scan) return yield* store.scan(filter, o);
  let after: FilterTerm | undefined;
  for (;;) {
    checkDeadline();
    const page = await store.query({
      filter: after ? [...filter, after] : filter,
      ...o,
      limit: PAGE_SIZE,
    });
    yield page;
    if (page.length < PAGE_SIZE) return;
    after = { field: "key", op: ">", value: (page[PAGE_SIZE - 1] as Hit).row.key };
  }
}

export async function* pages(
  { store, filter }: Searched,
  fields: Fields,
  o: { vectors?: boolean; searchText?: boolean } = {},
): AsyncIterable<Hit[]> {
  const ordered = filter.filter((t) => versionOrder(t, fields));
  const plain = filter.filter((t) => !versionOrder(t, fields));
  for await (const page of scan(store, plain, o)) {
    checkDeadline();
    yield page.filter(({ row }) => meetsOrder(row.fields, ordered));
  }
}

const ranked = (store: Store, query: StoreQuery) =>
  staged(query.vector ? "vectors" : "words", () => store.query({ ...query, names: true }));

async function rankStore(
  s: Searched,
  rankings: Ranking[],
  fields: Fields,
  observePool?: (size: number) => void,
): Promise<Hit[][]> {
  if (!s.filter.some((t) => versionOrder(t, fields))) {
    return Promise.all(
      rankings.map(({ query }) => ranked(s.store, { ...query, filter: s.filter })),
    );
  }
  // Rank only matching keys so rejected versions never consume the ranking's pool.
  const lists = rankings.map((): Hit[] => []);
  // A row can change between the two reads, so the second one checks the terms again.
  const ordered = s.filter.filter((t) => versionOrder(t, fields));
  const plain = s.filter.filter((t) => !versionOrder(t, fields));
  for await (const page of pages(s, fields)) {
    if (!page.length) continue;
    const filter: FilterTerm[] = [
      ...plain,
      { field: "key", op: "in", value: page.map((h) => h.row.key) },
    ];
    await Promise.all(
      rankings.map(async ({ query }, i) => {
        const hits = await ranked(s.store, {
          ...query,
          filter,
          limit: page.length,
          fields: [...new Set(ordered.map((t) => t.field))],
        });
        const list = lists[i] as Hit[];
        list.push(...hits.filter(({ row }) => meetsOrder(row.fields, ordered)));
        observePool?.(list.length);
        list.sort(
          (a, b) =>
            b.score - a.score || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0),
        );
        if (list.length > query.limit) list.length = query.limit;
      }),
    );
  }
  return lists;
}

/** Each ranking merged by score across stores, in ranking order. */
export async function rankedLists(
  asked: Searched[],
  rankings: Ranking[],
  fields: Fields,
  observePool?: (size: number) => void,
): Promise<Hit[][]> {
  checkDeadline();
  const lists = await Promise.all(asked.map((s) => rankStore(s, rankings, fields, observePool)));
  return rankings.map((_, i) => mergeByScore(lists.map((store) => store[i] as Hit[])));
}

/**
 * The rows of one document that the rankings place best, at most `limit`, each scored within the
 * document: by reciprocal rank fusion, or by its own score under a lone ranking. The document's
 * whole-text row stands for no place in it, so it is left out.
 */
export async function rowsWithin(
  s: Searched,
  id: string,
  rankings: Ranking[],
  fields: Fields,
  limit: number,
): Promise<Hit[]> {
  const filter: FilterTerm[] = [...s.filter, { field: "id", op: "=", value: id }];
  const pooled = rankings.map((r) => ({ ...r, query: { ...r.query, limit: poolFor(limit) } }));
  const lists = await rankedLists([{ store: s.store, filter }], pooled, fields);
  const best = bestWithin(lists, limit);
  const rows = await readRows(
    [{ store: s.store, filter }],
    best.map((h) => h.row),
    fields,
  );
  return best.flatMap(({ score }, i) => (rows[i] ? [{ row: rows[i], score }] : []));
}

/** `rowsWithin` for lists already read, each holding one document's rows. */
export function bestWithin(lists: Hit[][], limit: number): Hit[] {
  const scored = new Map<string, Hit>();
  for (const list of lists) {
    list
      .filter(({ row }) => !isDocumentTextRow(row))
      .forEach(({ row, score }, i) => {
        const had = scored.get(row.key);
        const add = lists.length === 1 ? score : 1 / (RRF_K + i + 1);
        scored.set(row.key, { row: had?.row ?? row, score: (had?.score ?? 0) + add });
      });
  }
  return [...scored.values()]
    .sort((a, b) => b.score - a.score || (a.row.key < b.row.key ? -1 : 1))
    .slice(0, limit);
}

/** The names of the matching rows. Only a filter on an ordered version has to read the rows. */
export async function* namesOf(s: Searched, fields: Fields): AsyncIterable<RowName[]> {
  if (s.store.names && !s.filter.some((t) => versionOrder(t, fields)))
    return yield* s.store.names(s.filter);
  for await (const page of pages(s, fields)) yield page.map(({ row }) => row);
}

/**
 * Reads the rows of these names, in their order. One removed since is left out, and so is one
 * replaced since that the filter no longer matches.
 */
export async function named(
  { store, filter }: Searched,
  names: RowName[],
  fields: Fields,
  o: { searchText?: boolean } = {},
): Promise<StoredRow[]> {
  const byKey = new Map<string, StoredRow>();
  for (let at = 0; at < names.length; at += PAGE_SIZE) {
    checkDeadline();
    const value = names.slice(at, at + PAGE_SIZE).map((n) => n.key);
    const these: FilterTerm[] = [...filter, { field: "key", op: "in", value }];
    for await (const page of pages({ store, filter: these }, fields, o))
      for (const { row } of page) byKey.set(row.key, row);
  }
  return names.flatMap(({ key }) => byKey.get(key) ?? []);
}

/**
 * The row each document is listed by: the first of its views, or its own text row when it has no
 * other. In no order.
 */
export async function leading(s: Searched, fields: Fields): Promise<Map<string, RowName>> {
  const kept = new Map<string, RowName>();
  for await (const page of namesOf(s, fields)) {
    for (const row of page) {
      const doc = documentOf({ row });
      const had = kept.get(doc);
      const [was, is] = [had && isDocumentTextRow(had), isDocumentTextRow(row)];
      if (!had || (was && !is) || (was === is && row.key < had.key)) kept.set(doc, row);
    }
  }
  return kept;
}

async function filtered(
  asked: Searched[],
  fields: Fields,
  limit: number,
  documentIds?: Set<string>,
): Promise<Hit[]> {
  const kept = new Map<string, { row: RowName; from: Searched }>();
  for (const s of asked) {
    const found = [...(await leading(s, fields))].sort(([, a], [, b]) => (a.key < b.key ? -1 : 1));
    for (const [doc, row] of found) {
      documentIds?.add(doc);
      const had = kept.get(doc);
      // A view in a later store names where a document is better than its own text row.
      if (!had || (isDocumentTextRow(had.row) && !isDocumentTextRow(row)))
        kept.set(doc, { row, from: s });
    }
    const first = [...kept.values()].slice(0, limit);
    if (!documentIds && first.length === limit && !first.some((h) => isDocumentTextRow(h.row)))
      break;
  }
  const first = [...kept.values()].slice(0, limit);
  const rows = new Map<RowName, StoredRow>();
  for (const s of asked) {
    const names = first.filter((h) => h.from === s).map((h) => h.row);
    const read = new Map((await named(s, names, fields)).map((row) => [row.key, row]));
    for (const name of names) {
      const row = read.get(name.key);
      if (row) rows.set(name, row);
    }
  }
  return first.flatMap(({ row }) => {
    const read = rows.get(row);
    return read ? { row: read, score: 0 } : [];
  });
}

/** The most passages one ranking reads while it looks for enough different documents. */
export const MAX_POOL = 10_000;

/**
 * Each ranking read as in `rankedLists`, then read deeper, doubling its pool up to
 * `MAX_POOL`, until its leading passages hold `documents` different documents or it has no
 * more matches. `leading` is each ranking's final pool; `lists` may be deeper.
 */
export async function deepRankedLists(
  asked: Searched[],
  rankings: Ranking[],
  fields: Fields,
  { pool, documents }: { pool: number; documents: number },
  from?: { lists: Hit[][]; depths: number[]; fetched: number[] },
): Promise<{
  lists: Hit[][];
  leading: Hit[][];
  depths: number[];
  fetched: number[];
  done: boolean;
}> {
  const lists = from ? [...from.lists] : await rankedLists(asked, rankings, fields);
  const leading: Hit[][] = [];
  const depths: number[] = [];
  const fetchedTo: number[] = [];
  await Promise.all(
    rankings.map(async (ranking, i) => {
      let depth = from?.depths[i] ?? pool;
      let fetched = from?.fetched[i] ?? ranking.query.limit;
      let list = lists[i] as Hit[];
      for (;;) {
        const lead = list.slice(0, depth);
        if (
          lead.length < depth ||
          depth >= MAX_POOL ||
          new Set(lead.map(documentOf)).size >= documents
        )
          break;
        depth = Math.min(MAX_POOL, depth * 2);
        if (depth > fetched) {
          fetched = depth;
          [list] = (await rankedLists(
            asked,
            [{ ...ranking, query: { ...ranking.query, limit: depth } }],
            fields,
          )) as [Hit[]];
        }
      }
      lists[i] = list;
      leading[i] = list.slice(0, depth);
      depths[i] = depth;
      fetchedTo[i] = fetched;
    }),
  );
  const done = rankings.every(
    (_, i) =>
      (leading[i] as Hit[]).length < (depths[i] as number) || (depths[i] as number) >= MAX_POOL,
  );
  return { lists, leading, depths, fetched: fetchedTo, done };
}

/**
 * Merge each ranking across stores by score, fuse rankings within each input, then fuse the
 * input lists with equal weight. With no ranking, the first matching documents, local first. The
 * hits of a ranking may only name their rows: `hitRows` reads them.
 */
export async function rankAcross(
  asked: Searched[],
  q: { words?: string; limit: number; documentIds?: Set<string>; pictureOdds?: number },
  vectors: QueryVectors,
  fields: Fields,
  spaces: Embedder[],
): Promise<Hit[]> {
  const rankings = rankingsFor(spaces, q.words?.trim() ?? "", vectors, poolFor(q.limit));
  checkDeadline();
  if (rankings.length === 0) return filtered(asked, fields, q.limit, q.documentIds);
  // The first pool's order stands; documents only a deeper read finds follow it.
  const pool = poolFor(q.limit);
  const read = await firstRead(asked, rankings, q.words?.trim() ?? "", fields, pool, spaces);
  const mix: WordsMix = {
    levels: read.levels,
    tops: read.tops,
    spaces,
    pictureOdds: q.pictureOdds,
  };
  const first = await deepRankedLists(asked, rankings, fields, { pool, documents: 0 }, read.from);

  // Documents that only a ranking without a share found follow all that the others find.
  const shared = { ...mix, shared: true };
  const fused = fuseInputs(first.leading, rankings, RRF_K, shared);
  const seen = new Set(bestViewPerDocument(fused).map(documentOf));
  if (seen.size >= q.limit) return fused;
  const deep = first.done
    ? first
    : await deepRankedLists(asked, rankings, fields, { pool, documents: q.limit }, first);
  for (const words of [shared, mix])
    for (const hit of fuseInputs(deep.leading, rankings, RRF_K, words)) {
      if (seen.has(documentOf(hit))) continue;
      seen.add(documentOf(hit));
      fused.push(hit);
    }
  return fused;
}

/** Whether other embedders built the store, so that a rebuild starts all of it over. */
export async function builtByOthers(store: Store, embedders: Embedder[]): Promise<boolean> {
  const built = await store.embedders();
  return built.length > 0 && !sameEmbedders(built, embedders.map(embedderRecord));
}

/**
 * A rebuild's reset: the whole store when other embedders built it, else only this tree (other
 * trees sharing the store keep their rows); a paid space keeps the vector cache. Then the
 * embedders are recorded.
 */
export async function startOver(
  store: Store,
  embedders: Embedder[],
  tree: string,
  origin: string = DEFAULT_ORIGIN,
): Promise<void> {
  const keepVectors = embedders.some((e) => e.paid === true);
  const current = embedders.map(embedderRecord);
  await writeBatch(store, async () => {
    const built = await store.embedders();
    if (built.length > 0 && !sameEmbedders(built, current)) {
      await store.reset({ keepVectors, tree });
    } else if (store.resetOrigin) {
      await store.resetOrigin(tree, origin, { keepVectors });
    } else {
      const others = (await store.sources(tree)).filter((s) => s.origin !== origin);
      const kept =
        others.length === 0
          ? []
          : (
              await store.query({
                filter: [
                  { field: "tree", op: "=", value: tree },
                  { field: "path", op: "in", value: others.map((s) => s.path) },
                ],
                vectors: true,
                limit: Number.MAX_SAFE_INTEGER,
              })
            ).map((h) => h.row as Row);
      await store.resetTree(tree, { keepVectors });
      if (others.length > 0) {
        await store.upsert(kept);
        await store.putSources(others);
      }
    }
    await store.recordEmbedders(widenedRecords(built, current) ?? current);
    if (store instanceof LanceStore) store.settled.add(tree);
  });
}

export interface SearchIndexOptions {
  /** The store folder; it holds the lock files. */
  dir: string;
  /** The image-text space: the first of the index's spaces. */
  embedder: Embedder;
  /** Further spaces, each its own embedder. */
  spaces?: Embedder[];
  /** Transcribes the audio of changed documents into transcript views. */
  removeSecrets?: boolean;
  transcriber?: Transcriber;
  source: Source;
  /** The collection's field declaration. */
  fields: Fields;
  /** The collection's speech language; detected per document when absent. */
  language?: string;
  /** The key of the rows this index keeps; any string, such as `treeKey(folder)`. */
  tree: string;
  /** An already open store; otherwise LanceDB is opened at `dir`. */
  store?: Store;
  platform?: LanceStoreOptions["platform"];
  importLance?: LanceStoreOptions["importLance"];
  /** How long `index()` waits for another writer; queries never wait. */
  lockTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  /** Never writes: `refresh` reports freshness against `builtFrom` and `index` refuses. */
  readOnly?: boolean;
}

const embedderLabel = (r: Pick<EmbedderRecord, "id" | "revision">): string =>
  `${r.id}@${r.revision}`;

const labels = (rs: Pick<EmbedderRecord, "id" | "revision">[]): string[] =>
  rs.map(embedderLabel).sort();

const sameEmbedders = (a: EmbedderRecord[], b: EmbedderRecord[]): boolean =>
  JSON.stringify(labels(a)) === JSON.stringify(labels(b));

/**
 * Whether a shared store is fresh for its source: built at the source's head, or at a commit since
 * which nothing the source covers changed. A source that cannot answer `changedSince` leaves it
 * fresh only at its build commit.
 */
export async function sharedFresh(
  built: BuiltFrom | undefined,
  head: (() => Promise<string>) | undefined,
  changedSince: ((commit: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (built === undefined) return false;
  if (head !== undefined && built.head === (await head())) return true;
  return changedSince !== undefined && !(await changedSince(built.head));
}

/** Read all matching media rows: earlier views may lack a vector in this space. */
export async function storedVector(
  store: Store,
  space: string,
  query: { filter: FilterTerm[]; modality?: "image" | "audio" },
): Promise<Float32Array | undefined> {
  checkDeadline();
  const hits = await store.query({
    filter: query.filter,
    kinds: query.modality ? [query.modality] : ["image", "audio"],
    vectors: true,
    limit: Number.MAX_SAFE_INTEGER,
  });
  return hits.find((h) => h.row.vectors?.[space])?.row.vectors?.[space];
}

/**
 * The stored image vector of these exact bytes, found by content hash: the vector cache first,
 * then the rows holding that hash. Embeds nothing; undefined when no index has it.
 */
export async function storedImageVector(
  indexes: SearchIndex[],
  bytes: Uint8Array,
  o: { allTrees?: boolean } = {},
): Promise<Float32Array | undefined> {
  const sha256 = sha256Hex(bytes);
  for (const ix of indexes) {
    const [cached] = await ix.store.cachedVectors(cacheKey(ix.tree, ix.embedder), [
      { sha256, view: "" },
    ]);
    if (cached) return cached.vec;
  }
  for (const ix of indexes) {
    const vec = await storedVector(ix.store, ix.embedder.id, {
      filter: [
        ...(o.allTrees ? [] : [{ field: "tree", op: "=" as const, value: ix.tree }]),
        { field: "sha256", op: "=", value: sha256 },
      ],
    });
    if (vec) return vec;
  }
  return undefined;
}

/**
 * Every listed document ranked by its stored image vector, most distant first, uncut. Reads only:
 * it embeds nothing and refreshes nothing, so a member not indexed is skipped.
 */
export async function outliers(
  indexes: SearchIndex[],
  ids: string[],
  filter: FilterTerm[] = [],
): Promise<{ members: number; ranking: RankedMember[] }> {
  for (const ix of indexes) await ix.assertSameEmbedder();
  const members: Member[] = [];
  for (const id of new Set(ids)) {
    for (const ix of indexes) {
      const vector = await storedVector(ix.store, ix.embedder.id, {
        filter: [
          { field: "tree", op: "=", value: ix.tree },
          { field: "id", op: "=", value: id },
          ...filter,
        ],
      });
      if (vector) {
        members.push({ id, vector });
        break;
      }
    }
  }
  return { members: members.length, ranking: findOutliers(members) };
}

export class SearchIndex {
  readonly dir: string;
  readonly tree: string;
  readonly store: Store;
  /** The image-text space. */
  readonly embedder: Embedder;
  /** Every space, the image-text space first. */
  readonly embedders: Embedder[];
  private readonly o: SearchIndexOptions;

  /** Lets an index that only read write from now on. */
  becomeWriter() {
    this.o.readOnly = false;
  }

  becomeReader() {
    this.o.readOnly = true;
  }

  private constructor(o: SearchIndexOptions, store: Store) {
    this.o = o;
    this.dir = o.dir;
    this.tree = o.tree;
    this.store = store;
    this.embedder = o.embedder;
    this.embedders = [o.embedder, ...(o.spaces ?? [])];
  }

  /** Opens without writing. Refuses on darwin-x64 before LanceDB is imported. */
  static async open(o: SearchIndexOptions): Promise<SearchIndex> {
    const store =
      o.store ??
      (await LanceStore.open(o.dir, {
        embedders: [o.embedder, ...(o.spaces ?? [])].map(embedderRecord),
        fields: o.fields,
        platform: o.platform,
        importLance: o.importLance,
        ...(o.lockTimeoutMs !== undefined && { lockTimeoutMs: o.lockTimeoutMs }),
      }));
    return new SearchIndex(o, store);
  }

  /** `recordHead`: record the source's head as built-from even when nothing changed (`index`). */
  private async refreshUnder(
    lock: { release(): Promise<void> },
    before?: (store: Store) => Promise<void>,
    recordHead = false,
  ): Promise<RefreshStats> {
    try {
      if (before) await before(this.store);
      checkDeadline();
      // The number is taken before the source is read, so that a newer save of a document stands.
      const stats = await numbered(this.store, () =>
        refreshTree({
          secrets: this.o.removeSecrets ? new SecretRemoval() : undefined,
          recordHead,
          store: this.store,
          embedders: this.embedders,
          ...(this.o.transcriber && { transcriber: this.o.transcriber }),
          source: this.o.source,
          fields: this.o.fields,
          tree: this.tree,
          ...(this.o.language !== undefined && { language: this.o.language }),
          onProgress: this.o.onProgress,
        }),
      );
      // One optimize per batch, under the lock.
      checkDeadline();
      if (stats.written + stats.removed > 0) await tended(this.store);
      return stats;
    } finally {
      await lock.release();
    }
  }

  /**
   * The store's writer: the step lock of the folder, which the operating system holds. A store
   * that is no folder locks the index's own folder the same way.
   */
  async acquireWriter(): Promise<{ release(): Promise<void> }> {
    const { store } = this;
    if (store instanceof LanceStore) return store.hold();
    await privateFolder(this.dir);
    const held = await lockFolder(this.dir, "step", { timeoutMs: this.o.lockTimeoutMs });
    return { release: async () => held.release() };
  }

  /** As `acquireWriter`, or nothing when another program is writing. */
  private async tryWriter(): Promise<{ release(): Promise<void> } | undefined> {
    const { store } = this;
    if (store instanceof LanceStore) return store.tryHold();
    await privateFolder(this.dir);
    const held = tryLock(this.dir, "step");
    return held && { release: async () => held.release() };
  }

  private async sharedFreshness(): Promise<boolean> {
    const { source } = this.o;
    return sharedFresh(
      await this.store.builtFrom(this.tree),
      source.head && (() => source.head!()),
      source.changedSince && ((commit) => source.changedSince!(commit)),
    );
  }

  /**
   * Brings the tree up to date unless another process holds the lock; never waits. A read-only
   * index writes nothing and reports whether its store is fresh for its source.
   */
  async refresh(): Promise<{ fresh: boolean; stats?: RefreshStats }> {
    if (this.o.readOnly) return { fresh: await this.sharedFreshness() };
    const lock = await this.tryWriter();
    if (!lock) return { fresh: false };
    return { fresh: true, stats: await this.refreshUnder(lock) };
  }

  /**
   * The writer's path (`search index`): waits its turn for the lock, then refreshes. A rebuild
   * resets the store and records its embedder under the lock first (a paid embedder keeps its
   * vector cache); `before` runs after that, under the same lock.
   */
  async index(
    options: { rebuild?: boolean; before?: (store: Store) => Promise<void> } = {},
  ): Promise<RefreshStats> {
    if (this.o.readOnly) {
      throw new GroveIndexError("invalid_input", "This index is read-only and never writes.", {
        hint: "Open it without readOnly to index.",
      });
    }
    if ((await this.o.source.clean?.()) === false) {
      throw new GroveIndexError(
        "source_unclean",
        "The source has uncommitted changes, so an index built from it would not match any commit.",
        { hint: "Commit or stash the changes, then index again." },
      );
    }
    const lock = await this.acquireWriter();
    const { rebuild, before } = options;
    if (rebuild) {
      try {
        await this.store.dropDamaged?.();
      } catch (error) {
        await lock.release();
        throw error;
      }
    }
    return this.refreshUnder(
      lock,
      async (store) => {
        if (rebuild) await startOver(store, this.embedders, this.tree, originOf(this.o.source));
        else await readForWrite(store, () => this.assertSameEmbedder());
        await before?.(store);
      },
      true,
    );
  }

  /**
   * One set of spaces per index: a store built by other embedders is rebuilt, never mixed. With
   * `sameTablesOnly`, LanceDB layouts may rank separately unless a local endpoint is involved.
   * Its store-wide ledger can point to a newer rebuild while old tables still hold deleted rows.
   * Answers the record it read.
   */
  async assertSameEmbedder(o: { sameTablesOnly?: boolean } = {}): Promise<EmbedderRecord[]> {
    const built = await this.store.embedders();
    if (o.sameTablesOnly && this.store instanceof LanceStore && !this.hasEndpoint(built)) {
      // Nor does a search read the table that a reindex has left: nothing is written there.
      const same = sameEmbedders(built, this.embedders.map(embedderRecord));
      if (built.length && !same && (await this.store.left())) this.checkEmbedders(built);
      return built;
    }
    this.checkEmbedders(built);
    if (!o.sameTablesOnly) await this.assertNotElsewhere();
    return built;
  }

  /**
   * An empty answer is a mistake when the documents are there, but in tables made for other
   * embedders. So is a write, which would split the collection in two.
   */
  async assertNotElsewhere(): Promise<void> {
    if (!(this.store instanceof LanceStore)) return;
    if (this.store.settled.has(this.tree)) return;
    if ((await this.store.builtFrom(this.tree)) !== undefined) return;
    if (!(await this.store.heldByAnotherLayout(this.tree))) return;
    this.checkEmbedders(await this.store.embedders());
    throw new GroveIndexError(
      "embedder_changed",
      `The collection "${this.tree}" was indexed with other embedders.`,
      { hint: "Rebuild the index: `gidx index --rebuild`, or index({ rebuild: true })." },
    );
  }

  private hasEndpoint(built: EmbedderRecord[]): boolean {
    return built.some((e) => e.localEndpoint) || this.embedders.some((e) => e.localEndpoint);
  }

  private checkEmbedders(built: EmbedderRecord[]): void {
    const current = this.embedders.map(embedderRecord);
    if (built.length === 0 || sameEmbedders(built, current)) return;
    throw new GroveIndexError(
      "embedder_changed",
      `The index was built by ${labels(built).join(", ")} and this request uses ${labels(current).join(", ")}.`,
      {
        hint: "Rebuild the index: `gidx index --rebuild`, or index({ rebuild: true }).",
        details: { built, current },
      },
    );
  }

  async status(): Promise<{
    embedder: Pick<EmbedderRecord, "id" | "revision">;
    recordedEmbedder: EmbedderRecord | null;
    recordedEmbedders: EmbedderRecord[];
    files: number;
    builtFrom: BuiltFrom | null;
    fresh: boolean;
    heardOtherwise?: NonNullable<IndexStatus["heardOtherwise"]>;
  }> {
    const { id, revision } = this.embedder;
    const builtFrom = await this.store.builtFrom(this.tree);
    checkDeadline();
    const recordedEmbedders = await this.store.embedders();
    checkDeadline();
    const sources = await this.store.sources(this.tree);
    const files = sources.length;
    const by = heardBy(this.o);
    const other = sources.filter((s) => heardOtherwise(s.meta, by));
    const pushed = other.filter((s) => s.origin === PUSH_ORIGIN);
    // Empty, unbuilt layouts can still discover the recorded endpoint for a rebuild.
    if ((builtFrom !== undefined || files > 0) && this.hasEndpoint(recordedEmbedders)) {
      this.checkEmbedders(recordedEmbedders);
    }
    // Other embedders are reported below, for the caller to compare.
    if (files === 0 && sameEmbedders(recordedEmbedders, this.embedders.map(embedderRecord)))
      await this.assertNotElsewhere();
    return {
      embedder: { id, revision },
      recordedEmbedder: recordedEmbedders[0] ?? null,
      recordedEmbedders,
      files,
      builtFrom: builtFrom ?? null,
      fresh: this.o.readOnly
        ? await this.sharedFreshness()
        : builtFrom !== undefined && other.length === pushed.length,
      ...(other.length > 0 && {
        heardOtherwise: {
          documents: other.length,
          pushed: pushed.length,
          pushedIds: pushed.slice(0, 100).map((s) => s.path),
        },
      }),
    };
  }

  /** What `index` would embed, counted without embedding or writing. */
  async pending(options: { rebuild?: boolean } = {}): Promise<PendingWork> {
    if (!options.rebuild) await this.assertSameEmbedder();
    return pendingWork({
      store: this.store,
      embedders: this.embedders,
      ...(this.o.transcriber && { transcriber: this.o.transcriber }),
      ...(this.o.language !== undefined && { language: this.o.language }),
      source: this.o.source,
      fields: this.o.fields,
      tree: this.tree,
      ...(options.rebuild !== undefined && { rebuild: options.rebuild }),
    });
  }

  outliers(ids: string[]): Promise<{ members: number; ranking: RankedMember[] }> {
    return outliers([this], ids);
  }

  /** The record widened before `embedding` sends a query under "provider-terms" (see `recordQueryTerms`). */
  private recordQueryTerms(embedding: Embedder[]): Promise<void> {
    return recordQueryTerms(this.store, this.embedders, embedding, {
      readOnly: this.o.readOnly === true,
      lock: () => this.acquireWriter(),
    });
  }

  private async likeVector(
    like: NonNullable<FindOptions["like"]>,
    indexes: SearchIndex[],
    allTrees: boolean,
    embedQuery: boolean,
  ): Promise<Float32Array> {
    if ("image" in like) {
      if (this.embedder.paid !== true || embedQuery) {
        if (!this.embedder.embedImages) {
          throw new GroveIndexError("invalid_input", "The image-text space takes no images.", {
            details: { space: this.embedder.id },
          });
        }
        await this.recordQueryTerms([this.embedder]);
        const embedImages = this.embedder.embedImages.bind(this.embedder);
        const [vector] = await embedding("image", [{}], () => embedImages([like.image]));
        return vector as Float32Array;
      }
      const stored = await storedImageVector(indexes, like.image, { allTrees });
      if (stored) return stored;
      throw notIndexed("image", sha256Hex(like.image));
    }
    const field = "id" in like ? "id" : "uri";
    const value = "id" in like ? like.id : like.uri;
    for (const ix of indexes) {
      const vec = await storedVector(ix.store, ix.embedder.id, {
        filter: [
          ...(allTrees ? [] : [{ field: "tree", op: "=" as const, value: ix.tree }]),
          { field, op: "=", value },
        ],
      });
      if (vec) return vec;
    }
    throw new GroveIndexError("invalid_input", `No indexed image for ${field} ${value}.`, {
      details: { [field]: value },
    });
  }

  /**
   * Merges each ranking by score across this index and `also`, then fuses rankings within each
   * input and weighs the input lists equally. Writable indexes refresh first unless the embedder
   * is paid. A paid query embeds nothing, answers from text and stored vectors and reports not fresh.
   */
  async find(q: FindOptions, o: { also?: SearchIndex[] } = {}): Promise<FindResult> {
    const indexes = [this, ...(o.also ?? [])];
    const terms: FilterTerm[] = [
      ...(q.where === undefined ? [] : parseWhere(q.where, this.o.fields)),
      ...checkTerms(q.filter ?? [], this.o.fields),
    ];
    const limit = q.limit ?? 20;
    // Indexes ranked together must all match.
    if (o.also?.length) for (const ix of indexes) await ix.assertSameEmbedder();
    else await this.assertSameEmbedder({ sameTablesOnly: true });
    const paid = this.embedders.some((e) => e.paid === true);
    const gate = this.o.transcriber !== undefined && gated(this.o.transcriber);
    const stores: FindResult["stores"] = [];
    for (const ix of indexes) {
      const fresh = ix.o.readOnly || !(paid || gate) ? (await ix.refresh()).fresh : false;
      stores.push({ tree: ix.tree, fresh, builtFrom: (await ix.store.builtFrom(ix.tree)) ?? null });
    }

    const words = q.words?.trim() ?? "";
    const vectors: QueryVectors = {};
    if (words !== "") {
      const free = this.embedders.filter((e) => !paidWords(e) || q.embedQuery === true);
      await this.recordQueryTerms(free.filter(paidWords));
      const embedded = await Promise.all(
        free.map((e) =>
          embedding("text", [{}], async () => e.embedQueries?.([words]) ?? e.embedTexts([words])),
        ),
      );
      if (free.length > 0) {
        vectors.words = Object.fromEntries(free.map((e, i) => [e.id, embedded[i]?.[0]])) as Record<
          string,
          Float32Array
        >;
      }
    }
    if (q.like) {
      vectors.examples = [
        {
          space: this.embedder.id,
          value: await this.likeVector(q.like, indexes, q.allTrees === true, q.embedQuery === true),
        },
      ];
    }

    const asked = indexes.map((ix) => ({
      store: ix.store,
      tree: q.allTrees ? undefined : ix.tree,
      filter: q.allTrees ? terms : [...terms, { field: "tree", op: "=" as const, value: ix.tree }],
    }));
    const ranked = await rankAcross(
      asked,
      { words, limit },
      vectors,
      this.o.fields,
      this.embedders,
    );
    // One row per document already after fusion.
    const best = bestViewPerDocument(ranked).slice(0, limit);
    const rows = await hitRows(
      asked,
      best.map((h) => h.row),
      this.o.fields,
    );
    const top = best.flatMap(({ score }, i) => (rows[i] ? [{ row: rows[i], score }] : []));
    const hits = top.map(
      ({ row, score }, i): FindHit => ({
        id: row.id,
        uri: row.uri,
        rank: i + 1,
        score,
        path: row.path,
        view: row.view,
        media: row.viewKind,
        ...(row.anchor && { anchor: row.anchor }),
        fields: row.fields,
        ...(row.text !== undefined && { text: row.text }),
      }),
    );
    return {
      hits,
      fresh: stores.every((s) => s.fresh),
      builtFrom: stores[stores.length - 1]?.builtFrom ?? undefined,
      stores,
    };
  }

  close(): void {
    (this.store as { close?: () => void }).close?.();
  }
}
