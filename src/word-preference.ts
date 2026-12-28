import type { FindQuery } from "./contract/find.ts";

/** A client default never overrides an explicit query choice. */
export function withEmbedWords(query: FindQuery, embedWords: boolean): FindQuery {
  return embedWords || query.embedQuery !== undefined ? query : { ...query, embedQuery: false };
}
