/**
 * Whether searches of the deployed server find what comparing every vector finds, without a filter,
 * with filters, and with a token whose own filter limits it to a few documents.
 */
import assert from "node:assert/strict";
import { connect } from "@lancedb/lancedb";
import type { FindQuery } from "../../src/contract/find.ts";
import type { FilterTerm } from "../../src/store.ts";
import { partOf, TOPICS, topicLines, topicOf, random } from "./collection.ts";

/** Of the ten nearest documents, the share a kind of search must find. */
export const LOWEST = 0.95;
const LIMIT = 10;

interface Vectors {
  id: string;
  vector: Float32Array;
}

/** The vector of every passage of a collection, as the index's table holds it. */
export async function vectorsOf(
  uri: string,
  storageOptions?: Record<string, string>,
  collection = "default",
) {
  const db = await connect(uri, { ...(storageOptions && { storageOptions }) });
  const all: Vectors[] = [];
  try {
    const name = (await db.tableNames()).find((table) => /^(rows|documents)_/.test(table));
    if (!name) throw new Error("The index has no rows.");
    const table = await db.openTable(name);
    const column = (await table.schema()).fields.find((f) => f.name.startsWith("vec_"))!.name;
    for await (const batch of table
      .query()
      .where(`${column} IS NOT NULL AND tree = '${collection}'`)
      .select(["id", column]))
      for (const row of batch)
        all.push({
          id: row.id as string,
          vector: Float32Array.from(row[column].toArray()),
        });
  } finally {
    db.close();
  }
  return all;
}

/** The nearest documents by their nearest passage. */
function nearest(asked: Float32Array, among: Vectors[]) {
  const best = new Map<string, number>();
  for (const { id, vector } of among) {
    let score = 0;
    for (let i = 0; i < asked.length; i++) score += asked[i]! * vector[i]!;
    if (score > (best.get(id) ?? -Infinity)) best.set(id, score);
  }
  return [...best].sort((a, b) => b[1] - a[1]).slice(0, LIMIT);
}

export interface Quality {
  /** One search by vector alone, with a token that is limited to what matches `limit`. */
  find(query: FindQuery, limit: FilterTerm[]): Promise<{ id: string }[]>;
  /** Embeds words as the server does. */
  embed(words: string): Promise<Float32Array>;
  vectors: Vectors[];
  lines: string[];
  log?: (line: string) => void;
}

/** Fails when a kind of search finds less than `LOWEST` of the documents nearest to it. */
export async function quality(o: Quality, searches = 40): Promise<string> {
  const topic = (value: string): FilterTerm => ({ field: "topic", op: "=", value });
  const part = (value: string): FilterTerm => ({ field: "part", op: "=", value });
  const kinds: [string, boolean, (i: number) => FilterTerm[]][] = [
    ["No filter", false, () => []],
    ["1% at random", false, (i) => [part(String(i % 100))]],
    // Its texts lie together, and the words of every other search are about something else.
    ["One topic", false, (i) => [topic(String((i * 7) % TOPICS))]],
    [
      "One topic, and 1% at random",
      false,
      (i) => [topic(String(i % TOPICS)), part(String(i % TOPICS))],
    ],
    ["All but one topic", false, (i) => [{ field: "topic", op: "!=", value: String(i % TOPICS) }]],
    ["A token limited to one topic", true, (i) => [topic(String((i * 7) % TOPICS))]],
  ];
  o.log?.(
    "| Search by vector alone | Documents that match | Found of the ten nearest | Lowest search |",
  );
  o.log?.("| --- | --- | --- | --- |");
  const low: string[] = [];
  for (const [kind, limited, terms] of kinds) {
    let found = 0;
    let wanted = 0;
    let lowest = 1;
    let matched = 0;
    for (let i = 0; i < searches; i++) {
      const filter = terms(i);
      const next = random(`quality-${kind}-${i}`);
      const from = i % 2 ? topicLines(o.lines, i % TOPICS) : o.lines;
      const words = from[Math.floor(next() * from.length)]!;
      const among = o.vectors.filter((v) => filter.every((term) => holds(v.id, term)));
      matched += new Set(among.map((v) => v.id)).size;
      const exact = nearest(await o.embed(words), among);
      assert.ok(exact.length, `${kind}: nothing matches`);
      const query: FindQuery = { words, mode: "vector", limit: LIMIT };
      const hits = await (limited ? o.find(query, filter) : o.find({ ...query, filter }, []));
      for (const { id } of hits)
        assert.ok(
          filter.every((term) => holds(id, term)),
          `${kind}: ${id} does not match`,
        );
      const ids = new Set(hits.map(({ id }) => id));
      const right = exact.filter(([id]) => ids.has(id)).length;
      found += right;
      wanted += exact.length;
      lowest = Math.min(lowest, right / exact.length);
    }
    const share = found / wanted;
    o.log?.(
      `| ${kind} | ${Math.round(matched / searches)} | ${(share * 100).toFixed(1)}% | ${Math.round(lowest * 100)}% |`,
    );
    if (share < LOWEST) low.push(`${kind}: ${(share * 100).toFixed(1)}%`);
  }
  assert.equal(low.length, 0, `Below ${LOWEST * 100}%: ${low.join(", ")}`);
  return `Quality: ${kinds.length * searches} searches. Each kind found at least ${LOWEST * 100}% of the documents that comparing every vector finds.`;
}

function holds(id: string, { field, op, value }: FilterTerm): boolean {
  const held = field === "topic" ? topicOf(id) : partOf(id);
  return op === "=" ? held === value : held !== value;
}
