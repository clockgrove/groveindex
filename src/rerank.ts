export const RERANK_LIMIT = 10;

/** Scores each text against the query; a higher score ranks first. */
export interface Reranker {
  (query: string, texts: string[]): Promise<number[]>;
  /** How many of the leading documents it reorders; 10 when absent. */
  readonly documents?: number;
  /** How many passages of each document it reads; 1 when absent. The best one becomes the hit. */
  readonly passages?: number;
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

/** The groups' best candidates, best first; ties keep the given order. */
export async function rerank<T extends { text?: string }>(
  query: string,
  groups: T[][],
  classify: Reranker,
): Promise<T[]> {
  if (!groups.length) return [];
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
