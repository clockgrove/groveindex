import { RRF_K } from "./find.ts";
import { OWN, own } from "./own.ts";

export const RERANK_LIMIT = 10;

/** Scores each text against the query. */
export type Scorer = (query: string, texts: string[]) => Promise<number[]>;

/**
 * A reranker from `loadReranker` or `hostedReranker`. It scores each text against the query; a
 * higher score ranks first.
 */
export interface Reranker {
  readonly [OWN]: "reranker";
  (query: string, texts: string[]): Promise<number[]>;
  /** How many of the leading documents it reorders; 10 when absent. */
  readonly documents?: number;
  /** How many passages of each document it reads; 1 when absent. The best one becomes the hit. */
  readonly passages?: number;
  /** Whether it reads each passage as plain text after its title and headings, and not the passage alone. */
  readonly headings?: boolean;
  /**
   * Whether its order and the search's count alike in the result; its order replaces the search's
   * when absent.
   */
  readonly blend?: boolean;
  /** The service the query and passages are sent to; absent for a local model. */
  readonly hosted?: { readonly id: string };
}

/** Makes a reranker of a function that scores. */
export const rerankerOf = (
  score: Scorer,
  settings: Partial<
    Pick<Reranker, "documents" | "passages" | "headings" | "blend" | "hosted">
  > = {},
): Reranker => own<Reranker>("reranker", Object.assign(score, settings));

/** The scores, one finite number per text; anything else is an error. */
export async function scoresOf(classify: Scorer, query: string, texts: string[]) {
  const scores = await classify(query, texts);
  if (scores.length !== texts.length || !scores.every(Number.isFinite))
    throw new Error("Invalid reranker scores");
  return scores;
}

/** The groups' best candidates, best first; ties keep the given order. */
export async function rerank<T extends { text?: string }>(
  query: string,
  groups: T[][],
  classify: Scorer & Pick<Reranker, "blend">,
): Promise<T[]> {
  if (!groups.length) return [];
  const flat = groups.flatMap((group, at) => group.map((item) => ({ at, item })));
  const scores = await scoresOf(
    classify,
    query,
    flat.map(({ item }) => item.text ?? ""),
  );
  const best = new Map<number, { at: number; item: T; score: number }>();
  flat.forEach(({ at, item }, i) => {
    const score = scores[i] as number;
    const had = best.get(at);
    if (had === undefined || score > had.score) best.set(at, { at, item, score });
  });
  const order = [...best.values()].sort((a, b) => b.score - a.score);
  if (!classify.blend) return order.map(({ item }) => item);
  return order
    .map(({ at, item }, i) => ({
      at,
      item,
      score: 1 / (RRF_K + 1 + at) + 1 / (RRF_K + 1 + i),
    }))
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ item }) => item);
}
