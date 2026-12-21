export const RERANK_LIMIT = 10;

export type Reranker = (query: string, texts: string[]) => Promise<number[]>;

export async function rerank<T extends { text?: string }>(
  query: string,
  hits: T[],
  classify: Reranker,
) {
  const top = hits.slice(0, RERANK_LIMIT);
  if (!top.length) return [];
  const scores = await classify(
    query,
    top.map((hit) => hit.text ?? ""),
  );
  if (scores.length !== top.length || !scores.every(Number.isFinite))
    throw new Error("Invalid reranker scores");
  return top
    .map((hit, i) => ({ hit, score: scores[i] as number }))
    .sort((a, b) => b.score - a.score)
    .map(({ hit }) => hit)
    .concat(hits.slice(top.length));
}
