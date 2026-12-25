/**
 * What an app asks a server besides searching everything: single documents, a filtered list, a
 * ranking of named documents, what is like one of them, and searches that a filter or a collection
 * narrows. Every answer is checked against the documents asked about.
 */
import type { FindQuery } from "../../src/contract/find.ts";
import type { FilterTerm } from "../../src/store.ts";
import { besideId, besideOf, idOf, partOf, pictureHash, queries, random } from "./collection.ts";

/** One read, as the caller's Worker sends it. */
export interface Read {
  operation: "get" | "list" | "find";
  request: object;
}

export interface Lookup {
  name: string;
  reads: Read[];
  /** What is wrong with the ids that one of the reads returned, if anything is. */
  wrong(ids: string[], read: number): string | undefined;
}

const NAMED = 25;
const PAGE = 50;

/** `count` reads, whose ids are each checked with `wrong`. */
const lookup = (
  name: string,
  count: number,
  read: (i: number) => Read,
  wrong: (id: string, i: number) => boolean,
): Lookup => ({
  name,
  reads: Array.from({ length: count }, (_, i) => read(i)),
  wrong: (ids, i) => (ids.length === 0 ? "nothing was found" : ids.find((id) => wrong(id, i))),
});
const find = (query: FindQuery): Read => ({ operation: "find", request: query });

/** Searches of the second collection, by a server that serves it. */
export function besideLookup(documents: number, count: number, lines: string[]): Lookup {
  const words = queries("words", count, lines);
  // The numbers of its texts begin where those of the first collection end.
  const first = Number(besideId(documents, 0).split("-")[1]);
  return lookup(
    `Words in the second collection, ${besideOf(documents).toLocaleString("en-US")} texts`,
    count,
    (i) => find(words[i]!),
    (id) => Number(id.split("-")[1]) < first,
  );
}

/** `count` reads of each kind over a collection of `documents` documents. */
export function lookups(documents: number, count: number, lines: string[]): Lookup[] {
  const any = (seed: string) => idOf(Math.floor(random(seed)() * documents));
  const image = (seed: string) => {
    const next = random(seed);
    for (;;) {
      const id = idOf(Math.floor(next() * documents));
      if (id.startsWith("image-")) return id;
    }
  };
  const words = queries("words", count, lines);
  const kind = (
    name: string,
    read: (i: number) => Read,
    wrong: (id: string, i: number) => boolean,
  ) => lookup(name, count, read, wrong);
  const parts = (i: number, many: number) =>
    Array.from({ length: many }, (_, k) => String((i + k) % 100));
  const among = (values: string[]): FilterTerm[] => [{ field: "part", op: "in", value: values }];
  const ranked = Array.from({ length: count }, (_, i) =>
    Array.from({ length: NAMED }, (_, k) => any(`rank-${i}-${k}`)),
  );
  const images = Array.from({ length: count }, (_, i) => image(`like-${i}`));
  return [
    kind(
      "`get` by id",
      (i) => ({ operation: "get", request: { id: any(`get-${i}`) } }),
      (id, i) => id !== any(`get-${i}`),
    ),
    kind(
      `Rank ${NAMED} named documents`,
      (i) => find({ ...words[i], filter: [{ field: "id", op: "in", value: ranked[i]! }] }),
      (id, i) => !ranked[i]!.includes(id),
    ),
    kind(
      "`like` by id",
      (i) => find({ like: { id: images[i]! }, limit: 10 }),
      () => false,
    ),
    kind(
      "`like` by address",
      (i) => find({ like: { uri: `bench:${images[i]}` }, limit: 10 }),
      () => false,
    ),
    kind(
      "`like` by hash",
      (i) => find({ like: { sha256: pictureHash(images[i]!) }, limit: 10 }),
      () => false,
    ),
    kind(
      `\`list\` ${PAGE} of 1%`,
      (i) => ({ operation: "list", request: { filter: among(parts(i, 1)), limit: PAGE } }),
      (id, i) => partOf(id) !== String(i % 100),
    ),
    kind(
      "Words among 1%",
      (i) => find({ ...words[i], filter: among(parts(i, 1)) }),
      (id, i) => partOf(id) !== String(i % 100),
    ),
    kind(
      "Words among 10%",
      (i) => find({ ...words[i], filter: among(parts(i, 10)) }),
      (id, i) => !parts(i, 10).includes(partOf(id)),
    ),
  ];
}
