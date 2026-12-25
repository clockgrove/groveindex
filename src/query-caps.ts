import type { Example, FindQuery, FindResult } from "./contract/find.ts";
import { GroveIndexError } from "./errors.ts";
import { countWords } from "./find.ts";
import { HELD_IDS } from "./portable.ts";
import { pageLimit } from "./search-page.ts";

export interface QueryCaps {
  maxLimit: number;
  /** Words a keyword search looks for in one query. The text models read the first few hundred. */
  maxWords: number;
  maxLike: number;
  maxLikeBytes: number;
  maxCollections: number;
  maxFilterTerms: number;
  /** Values in the `in` lists of one request's filter. */
  maxFilterValues: number;
  /** Ids one `outliers` compares. */
  maxOutlierIds: number;
  /** Ids one `held-documents` asks for. */
  maxHeldIds: number;
  maxConcurrentReads: number;
}

export function queryCaps(options?: Partial<QueryCaps>): QueryCaps {
  const caps = {
    maxLimit: 100,
    maxWords: 500,
    maxLike: 16,
    maxLikeBytes: 8 * 1024 * 1024,
    maxCollections: 8,
    maxFilterTerms: 64,
    maxFilterValues: 10_000,
    maxOutlierIds: 1_000,
    maxHeldIds: HELD_IDS,
    maxConcurrentReads: 16,
    ...options,
  };
  for (const [key, value] of Object.entries(caps)) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new GroveIndexError("invalid_input", `${key} must be a positive integer.`);
  }
  return caps;
}

/** The most bytes of a body from a caller that only reads: its examples as base64, and the rest. */
export const readBodyLimit = ({ maxLikeBytes }: QueryCaps): number =>
  2 * maxLikeBytes + 4 * 1024 * 1024;

function bytes(example: Example): number {
  if ("id" in example) return Buffer.byteLength(example.id);
  if ("uri" in example) return Buffer.byteLength(example.uri);
  if ("sha256" in example) return Buffer.byteLength(example.sha256);
  if ("vector" in example)
    return (
      example.vector.length * Float32Array.BYTES_PER_ELEMENT +
      Buffer.byteLength(example.space ?? "")
    );
  return Buffer.from("image" in example ? example.image : example.audio, "base64").length;
}

const over = (caps: QueryCaps, key: keyof QueryCaps, why: string) =>
  new GroveIndexError("invalid_input", `Query exceeds ${key}: ${why}.`, {
    details: { cap: key, maximum: caps[key] },
  });

function check(caps: QueryCaps, key: keyof QueryCaps, count: number) {
  if (count > caps[key]) throw over(caps, key, `${count} is over the limit of ${caps[key]}`);
}

function checkWords(caps: QueryCaps, words: string) {
  // Longer than that many words are in any language, so not worth splitting.
  if (words.length > 100 * caps.maxWords)
    throw over(caps, "maxWords", `${words.length} characters are more than ${caps.maxWords} words`);
  check(caps, "maxWords", countWords(words));
}

export function checkLike(caps: QueryCaps, like: Example | Example[]) {
  const examples = Array.isArray(like) ? like : [like];
  check(caps, "maxLike", examples.length);
  check(
    caps,
    "maxLikeBytes",
    examples.reduce((sum, ex) => sum + bytes(ex), 0),
  );
}

export function checkedQuery(caps: QueryCaps, query: FindQuery, collections = 1): FindQuery {
  const limit = query.limit ?? Math.min(pageLimit(query), caps.maxLimit);
  check(caps, "maxLimit", limit);
  if (query.words) checkWords(caps, query.words);
  if (query.merge) {
    check(caps, "maxLimit", query.merge.limit ?? limit);
    check(caps, "maxLike", query.merge.examples.length);
  }
  if (query.like) checkLike(caps, query.like);
  check(caps, "maxCollections", collections);
  checkFilter(caps, query);
  return { ...query, limit };
}

export function checkFilter(caps: QueryCaps, o: Pick<FindQuery, "where" | "filter"> = {}) {
  const where = typeof o.where === "string" ? 1 : (o.where?.length ?? 0);
  check(caps, "maxFilterTerms", where + (o.filter?.length ?? 0));
  check(
    caps,
    "maxFilterValues",
    o.filter?.reduce((sum, { value }) => sum + (Array.isArray(value) ? value.length : 0), 0) ?? 0,
  );
  checkOrder(o);
}

/** A server's answers name no file path, so nobody orders by one. A key's own filter still may. */
export function checkOrder({ where = [], filter = [] }: Pick<FindQuery, "where" | "filter">) {
  if (
    [where].flat().some((term) => /^\s*(uri|path)\s*[<>]/.test(term)) ||
    filter.some(({ field, op, access }) => !access && /^(uri|path)$/.test(field) && /[<>]/.test(op))
  )
    throw new GroveIndexError(
      "invalid_input",
      "A server compares uri and path only with = and !=.",
    );
}

export const checkOutliers = (caps: QueryCaps, ids: string[]) =>
  check(caps, "maxOutlierIds", ids.length);

export const checkHeld = (caps: QueryCaps, ids: string[]) => check(caps, "maxHeldIds", ids.length);

export interface ExampleSearch {
  findWithExamples<T>(
    query: Omit<FindQuery, "like">,
    examples: T[],
    resolve: (input: T) => Promise<Example>,
  ): Promise<FindResult>;
}

export async function resolveExamples<T>(
  caps: QueryCaps,
  examples: T[],
  resolve: (input: T) => Promise<Example>,
) {
  check(caps, "maxLike", examples.length);
  const like: Example[] = [];
  let total = 0;
  for (const input of examples) {
    const example = await resolve(input);
    total += bytes(example);
    check(caps, "maxLikeBytes", total);
    like.push(example);
  }
  return like;
}
