import { isEnglish, isForeign, isForeignPassage } from "./common-words.ts";

export const RERANK_LIMIT = 10;

/** Scores each text against the query; a higher score ranks first. */
export interface Reranker {
  (query: string, texts: string[]): Promise<number[]>;
  /** How many of the leading documents it reorders; 10 when absent. */
  readonly documents?: number;
  /** How many passages of each document it reads; 1 when absent. The best one becomes the hit. */
  readonly passages?: number;
  /** Whether it reads each passage as plain text after its title and headings, and not the passage alone. */
  readonly headings?: boolean;
  /**
   * The one language it reads; any when absent. A document in another keeps its place, and a search
   * in another, or that finds nothing it reads, keeps its order.
   */
  readonly language?: "en";
  /** What a result calls it. */
  readonly id?: string;
  /** The service the query and passages are sent to; absent for a local model. */
  readonly hosted?: { readonly id: string };
}

/** The scores, one finite number per text; anything else is an error. */
export async function scoresOf(classify: Reranker, query: string, texts: string[]) {
  const scores = await classify(query, texts);
  if (scores.length !== texts.length || !scores.every(Number.isFinite))
    throw new Error("Invalid reranker scores");
  return scores;
}

/**
 * Whether a reranker reads the language of each document, given its passages. A table, code or a list
 * of names has none: it is read when the query, or another document found, is in the reranker's.
 */
function readable(query: string, groups: { text?: string }[][], { language }: Reranker): boolean[] {
  if (language === undefined) return groups.map(() => true);
  if (isForeign(query)) return groups.map(() => false);
  const texts = groups.map((group) => group.map(({ text }) => text ?? "").join("\n"));
  const english = texts.map(isEnglish);
  const among = english.includes(true) || isEnglish(query);
  return texts.map((text, i) => english[i] || (among && !isForeignPassage(text)));
}

/**
 * The groups' best candidates, best first; ties keep the given order. A group in a language the
 * reranker does not read keeps its place and its first candidate. Undefined when all of them are.
 */
export async function rerank<T extends { text?: string }>(
  query: string,
  groups: T[][],
  classify: Reranker,
): Promise<T[] | undefined> {
  if (!groups.length) return [];
  const reads = readable(query, groups, classify);
  if (!reads.includes(true)) return undefined;
  const best = await bestOf(
    query,
    groups.filter((_, i) => reads[i]),
    classify,
  );
  return groups.map((group, i) => (reads[i] ? best.shift() : group[0]) as T);
}

async function bestOf<T extends { text?: string }>(
  query: string,
  groups: T[][],
  classify: Reranker,
): Promise<T[]> {
  const flat = groups.flatMap((group, at) => group.map((item) => ({ at, item })));
  const scores = await scoresOf(
    classify,
    query,
    flat.map(({ item }) => item.text ?? ""),
  );
  const best = new Map<number, { item: T; score: number }>();
  flat.forEach(({ at, item }, i) => {
    const score = scores[i] as number;
    const had = best.get(at);
    if (had === undefined || score > had.score) best.set(at, { item, score });
  });
  return [...best.values()].sort((a, b) => b.score - a.score).map(({ item }) => item);
}
