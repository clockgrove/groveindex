/**
 * Whether searches of the deployed server find what comparing every vector finds, without a filter,
 * with filters, and with a token whose own filter limits it to a few documents.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { connect } from "@lancedb/lancedb";
import type { FindQuery, FindResult } from "../../src/contract/find.ts";
import type { FilterTerm } from "../../src/store.ts";
import { partOf, TOPICS, topicLines, topicOf, random } from "./collection.ts";

/** Of the ten nearest documents, the share a kind of search must find. */
export const LOWEST = 0.95;
const LIMIT = 10;

interface Vectors {
  id: string;
  vector: Float32Array;
}

/** The vector of every passage of a collection, as the index's table holds it, read as it is used. */
export async function* vectorsOf(
  uri: string,
  collection = "default",
  only: Only = {},
): AsyncGenerator<Vectors> {
  const db = await connect(uri);
  try {
    const name = (await db.tableNames()).find((table) => table.startsWith("documents_"));
    if (!name) throw new Error("The index has no rows.");
    const table = await db.openTable(name);
    // A space's column ends with a hash of the space's id.
    const space = only.space && createHash("sha256").update(only.space).digest("hex").slice(0, 12);
    const columns = (await table.schema()).fields
      .map((field) => field.name)
      .filter((column) => column.startsWith("vec_") && column.endsWith(space ?? ""));
    if (!columns.length) throw new Error("The rows have no vectors.");
    for (const column of columns) {
      const where = [
        `${column} IS NOT NULL`,
        `tree = '${collection}'`,
        ...(only.id ? [`id = '${only.id}'`] : []),
        ...(only.kind ? [`\`viewKind\` = '${only.kind}'`] : []),
      ];
      for await (const batch of table.query().where(where.join(" AND ")).select(["id", column]))
        for (const row of batch)
          yield {
            id: row.id as string,
            vector: Float32Array.from(row[column].toArray()),
          };
    }
  } finally {
    db.close();
  }
}

/** Limits what `vectorsOf` reads to a space, a document or a kind of view. */
interface Only {
  space?: string;
  id?: string;
  kind?: "text" | "image" | "audio";
}

/** The nearest documents by their nearest passage, as the passages go by. */
class Nearest {
  /** Nearest first. */
  readonly found: { id: string; score: number }[] = [];

  see({ id, vector }: Vectors, asked: Float32Array) {
    let score = 0;
    for (let i = 0; i < asked.length; i++) score += asked[i]! * vector[i]!;
    const { found } = this;
    if (found.length === LIMIT && score <= found[LIMIT - 1]!.score) return;
    const before = found.findIndex((one) => one.id === id);
    if (before >= 0) {
      if (score <= found[before]!.score) return;
      found.splice(before, 1);
    }
    const at = found.findIndex((one) => score > one.score);
    found.splice(at < 0 ? found.length : at, 0, { id, score });
    found.length = Math.min(found.length, LIMIT);
  }
}

export interface Quality {
  /** One search by vector alone, with a token that is limited to what matches `limit`. */
  find(query: FindQuery, limit: FilterTerm[]): Promise<Pick<FindResult, "hits" | "nextCursor">>;
  /** Embeds words as the server does. */
  embed(words: string): Promise<Float32Array>;
  /**
   * The space searched, of a server with several: its texts by words, which find other media too, or
   * its `media` by the words' vector.
   */
  space?: string;
  media?: "pictures" | "sounds";
  /** Every vector of that space. They are read once. */
  vectors: AsyncIterable<Vectors>;
  lines: string[];
  log?: (line: string) => void;
}

/** One search, and what comparing every vector finds for it. */
interface Asked {
  kind: string;
  words: string;
  filter: FilterTerm[];
  vector: Float32Array;
  exact: Nearest;
  /** How many documents its filter lets in. */
  matched: number;
}

/** The ten nearest documents that a search finds in the space asked for. */
async function searched(
  o: Quality,
  words: string,
  vector: Float32Array,
  filter: FilterTerm[],
  limited: boolean,
) {
  const query: FindQuery = {
    ...(o.media ? { like: { vector: [...vector], space: o.space! } } : { words }),
    mode: "vector",
    limit: LIMIT,
    ...(!limited && { filter }),
  };
  const limit = limited ? filter : [];
  if (!o.space || o.media) return (await o.find(query, limit)).hits;
  // Pictures stand between the texts, so more hits are read until each of the texts' first ten is there.
  const found = new Map<number, { id: string }>();
  let cursor: string | undefined;
  // The server looks as far for 25 hits as for 10.
  for (let page = 0; page < 8 && found.size < LIMIT; page++) {
    const result = await o.find({ ...query, limit: 25, ...(cursor && { cursor }) }, limit);
    for (const hit of result.hits) {
      const own = hit.signals.find((s) => s.signal === "words-text" && s.space === o.space);
      if (own && own.rank <= LIMIT) found.set(own.rank, hit);
    }
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return [...found.values()];
}

/** Fails when a kind of search finds less than `LOWEST` of the documents nearest to it. */
export async function quality(o: Quality, searches = 40): Promise<string> {
  const topic = (value: string): FilterTerm => ({ field: "topic", op: "=", value });
  const part = (value: string): FilterTerm => ({ field: "part", op: "=", value });
  const tenth = (i: number): FilterTerm => ({
    field: "part",
    op: "in",
    value: Array.from({ length: 10 }, (_, k) => String((i + k) % 100)),
  });
  // Only texts have a topic.
  const all: [string, boolean, (i: number) => FilterTerm[], media?: boolean][] = [
    ["No filter", false, () => [], true],
    ["1% at random", false, (i) => [part(String(i % 100))], true],
    ["10% at random", false, (i) => [tenth(i)], true],
    // Its texts lie together, and the words of every other search are about something else.
    ["One topic", false, (i) => [topic(String((i * 7) % TOPICS))]],
    [
      "One topic, and 1% at random",
      false,
      (i) => [topic(String(i % TOPICS)), part(String(i % TOPICS))],
    ],
    [
      "All but one topic",
      false,
      (i) => [{ field: "topic", op: "!=", value: String(i % TOPICS) }],
      true,
    ],
    o.media
      ? ["A token limited to 1% at random", true, (i) => [part(String(i % 100))], true]
      : ["A token limited to one topic", true, (i) => [topic(String((i * 7) % TOPICS))]],
  ];
  const kinds = all.filter(([, , , media]) => !o.media || media);
  o.log?.(
    "| Search by vector alone | Documents that match | Found of the ten nearest | Lowest search |",
  );
  o.log?.("| --- | --- | --- | --- |");
  const asked: Asked[] = [];
  for (const [kind, , terms] of kinds)
    for (let i = 0; i < searches; i++) {
      const next = random(`quality-${kind}-${i}`);
      const from = i % 2 ? topicLines(o.lines, i % TOPICS) : o.lines;
      const words = from[Math.floor(next() * from.length)]!;
      asked.push({
        kind,
        words,
        filter: terms(i),
        vector: await o.embed(words),
        exact: new Nearest(),
        matched: 0,
      });
    }
  const seen = new Set<string>();
  // Documents with the same fields match the same searches.
  const matching = new Map<string, Asked[]>();
  for await (const one of o.vectors) {
    const fields = `${topicOf(one.id)}/${partOf(one.id)}`;
    let some = matching.get(fields);
    if (!some) {
      some = asked.filter(({ filter }) => filter.every((term) => holds(one.id, term)));
      matching.set(fields, some);
    }
    if (!seen.has(one.id)) for (const search of some) search.matched++;
    seen.add(one.id);
    for (const { exact, vector } of some) exact.see(one, vector);
  }
  const low: string[] = [];
  for (const [kind, limited] of kinds) {
    let found = 0;
    let wanted = 0;
    let lowest = 1;
    let matched = 0;
    for (const search of asked.filter((one) => one.kind === kind)) {
      const { words, vector, filter } = search;
      const exact = search.exact.found;
      matched += search.matched;
      // Of a few documents, 1% may be none.
      if (!exact.length && seen.size < 1_000) continue;
      assert.ok(exact.length, `${kind}: nothing matches`);
      const hits = await searched(o, words, vector, filter, limited);
      for (const { id } of hits)
        assert.ok(
          filter.every((term) => holds(id, term)),
          `${kind}: ${id} does not match`,
        );
      const ids = new Set(hits.map(({ id }) => id));
      const right = exact.filter(({ id }) => ids.has(id)).length;
      found += right;
      wanted += exact.length;
      lowest = Math.min(lowest, right / exact.length);
    }
    if (!wanted) {
      o.log?.(`| ${kind} | 0 | | |`);
      continue;
    }
    const share = found / wanted;
    o.log?.(
      `| ${kind} | ${Math.round(matched / searches)} | ${(share * 100).toFixed(1)}% | ${Math.round(lowest * 100)}% |`,
    );
    if (share < LOWEST) low.push(`${kind}: ${(share * 100).toFixed(1)}%`);
  }
  assert.equal(low.length, 0, `Below ${LOWEST * 100}%: ${low.join(", ")}`);
  return `Quality${o.space ? ` of ${o.space}, ${o.media ?? "texts"}` : ""}: ${kinds.length * searches} searches. Each kind found at least ${LOWEST * 100}% of the documents that comparing every vector finds.`;
}

function holds(id: string, { field, op, value }: FilterTerm): boolean {
  const held = field === "topic" ? topicOf(id) : partOf(id);
  if (op === "in") return value.includes(held);
  return op === "=" ? held === value : held !== value;
}
