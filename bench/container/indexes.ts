/**
 * What the indexes of an index folder save and cost, measured with LanceDB on this machine:
 * `node bench/container/indexes.ts --dir <folder>`.
 * The lookups of single rows are timed with the indexes of the fields, and again with all of them
 * dropped, and each is then built again. The searches of each space's vectors are timed through its
 * index and by comparing every vector, and the index is built again in a process of its own, whose
 * memory at most is read. The folder is changed, so give it a copy that nothing else uses.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import * as lancedb from "@lancedb/lancedb";
import { PARTS } from "../../src/documents-table.ts";
import { vectorIndexOf } from "../../src/lance-store/indexes.ts";
import { sqlString } from "../../src/lance-store/rows.ts";
import { VECTOR_COLUMN_PREFIX } from "../../src/store.ts";
import { random } from "./collection.ts";
import { percentile } from "./percentile.ts";

type Row = Record<string, string>;

/** The lookups of one row by its fields, each asked as the store asks it. */
const LOOKUPS: { name: string; table: "documents" | "vectors"; where: (row: Row) => string }[] = [
  { name: "Rows by `key`", table: "documents", where: (r) => `key IN (${sqlString(r.key!)})` },
  ...(["id", "uri", "sha256"] as const).map((column) => ({
    name: `Rows by \`${column}\``,
    table: "documents" as const,
    where: (r: Row) =>
      `${PARTS} AND (tree = ${sqlString(r.tree!)} AND ${column} = ${sqlString(r[column]!)})`,
  })),
  {
    name: "Sources by (`tree`, `path`)",
    table: "documents",
    where: (r) =>
      `_row = 'document' AND tree = ${sqlString(r.tree!)} AND path IN (${sqlString(r.path!)})`,
  },
  {
    name: "Cached vectors by (`embedder`, `sha256`)",
    table: "vectors",
    where: (r) => `embedder = ${sqlString(r.embedder!)} AND sha256 IN (${sqlString(r.sha256!)})`,
  },
];
const COLUMNS = {
  documents: ["key", "tree", "id", "uri", "sha256", "path"],
  vectors: ["embedder", "sha256"],
};

const shown = (ms: number) => ms.toFixed(1);
const elapsed = async (work: () => Promise<unknown>) => {
  const start = performance.now();
  await work();
  return performance.now() - start;
};

/** Rows from all over a table, the same ones each time. */
async function some(table: lancedb.Table, columns: string[], count: number): Promise<Row[]> {
  const rows = await table.countRows();
  const next = random("lookups");
  // Rows of other kinds lie between those of documents.
  const offsets = new Set(Array.from({ length: count * 4 }, () => Math.floor(next() * rows)));
  const found: Row[] = await table
    .takeOffsets([...offsets])
    .select(columns)
    .toArray();
  return found.filter((row) => columns.every((column) => row[column])).slice(0, count);
}

const isVector = ({ columns }: lancedb.IndexConfig) => columns[0]!.startsWith(VECTOR_COLUMN_PREFIX);
/** An index of a plain field, which finds rows by its value. */
const isField = (index: lancedb.IndexConfig) => /^(btree|bitmap)$/i.test(index.indexType);

/** Measures the indexes of the folder and gives the lines for docs/bench.md. */
export async function indexes(
  dir: string,
  o: { documents?: number; searches?: number; log?: (line: string) => void } = {},
): Promise<string[]> {
  const { searches = 50, log = console.log } = o;
  const lines: string[] = [];
  const say = (line: string) => {
    lines.push(line);
    if (line) log(line);
  };
  const db = await lancedb.connect(dir);
  try {
    const name = (await db.tableNames()).find((table) => table.startsWith("documents_"));
    if (!name) throw new Error("The index has no rows.");
    const tables = {
      documents: await db.openTable(name),
      vectors: await db.openTable("vectors"),
    };
    const of = o.documents ? `${o.documents.toLocaleString("en-US")} documents, ` : "";
    const counts = [await tables.documents.countRows(), await tables.vectors.countRows()];
    say(
      `Indexes of a folder with ${of}${counts[0]!.toLocaleString("en-US")} rows and ${counts[1]!.toLocaleString("en-US")} cached vectors, on the machine of the bench. Milliseconds in LanceDB alone, one at a time.`,
    );

    const samples = {
      documents: await some(tables.documents, COLUMNS.documents, searches),
      vectors: await some(tables.vectors, COLUMNS.vectors, searches),
    };
    const ask = async (count: number) => {
      const all: number[][] = [];
      for (const { name, table, where } of LOOKUPS) {
        const times: number[] = [];
        for (const row of samples[table].slice(0, count)) {
          let found: Row[] = [];
          times.push(
            await elapsed(async () => {
              const query = tables[table].query().where(where(row)).select(COLUMNS[table]);
              found = await query.toArray();
            }),
          );
          assert.ok(found.length > 0, `${name}: nothing was found`);
          // Rows that many documents share would make it a read of them all.
          const one = new Set(found.map(({ id, path, sha256 }) => id ?? path ?? sha256));
          assert.equal(one.size, 1, `${name}: ${one.size} documents were found`);
        }
        assert.ok(times.length > 0, `${name}: the table has no rows to look up`);
        all.push(times);
      }
      return all;
    };
    const indexed = await ask(searches);
    const built: string[] = [];
    const dropped: { kind: string; table: lancedb.Table; index: lancedb.IndexConfig }[] = [];
    for (const [kind, table] of Object.entries(tables))
      for (const index of (await table.listIndices()).filter(isField)) {
        await table.dropIndex(index.name);
        dropped.push({ kind, table, index });
      }
    // Each reads the whole columns, so fewer are enough.
    const scanned = await ask(Math.ceil(searches / 5)).finally(async () => {
      for (const { kind, table, index } of dropped) {
        const { Index } = lancedb;
        const config = /bitmap/i.test(index.indexType) ? Index.bitmap() : Index.btree();
        const ms = await elapsed(() => table.createIndex(index.columns[0]!, { config }));
        built.push(`${kind} \`${index.columns[0]}\` ${(ms / 1000).toFixed(1)} s`);
      }
    });
    say("");
    say("| Lookup | With its index, p50 | p95 | Without, p50 | p95 |");
    say("| --- | ---: | ---: | ---: | ---: |");
    for (const [i, { name }] of LOOKUPS.entries()) {
      const cells = [indexed[i]!, scanned[i]!].flatMap((ms) =>
        [50, 95].map((p) => shown(percentile(ms, p))),
      );
      say(`| ${name} | ${cells.join(" | ")} |`);
    }
    say("");
    say(`Built again: ${built.join(", ")}.`);

    const spaces = (await tables.documents.listIndices()).filter(isVector);
    if (!spaces.length) return lines;
    say("");
    say(
      "| Vectors of | Vectors | Index, p50 | p95 | Every vector, p50 | p95 | Build | Memory of the build at most |",
    );
    say("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const { columns } of spaces) {
      const column = columns[0]!;
      const has = `array_element(${column}, 1) IS NOT NULL`;
      const asked = await tables.documents
        .query()
        .where(`${has} AND tree = 'default'`)
        .select([column])
        .limit(searches)
        .toArray();
      const search = async (every: boolean, count: number) => {
        const times: number[] = [];
        for (const row of asked.slice(0, count)) {
          const query = tables.documents
            .vectorSearch(Array.from(row[column].toArray() as Float32Array))
            .column(column)
            .distanceType("cosine")
            .where("tree = 'default'")
            .select(["key", "_distance"])
            .limit(10);
          // As the store reads its index: all of it, and at least 100 rows compared again.
          const one = every ? query.bypassVectorIndex() : query.searchEffort(1).refineFactor(10);
          times.push(await elapsed(() => one.toArray()));
        }
        return times;
      };
      // The first loads the index, which a warm server has done.
      await search(false, 1);
      const [through, flat] = [
        await search(false, searches),
        await search(true, Math.ceil(searches / 5)),
      ];
      const { ms, peak } = await buildAlone(dir, name, column);
      const cells = [through, flat].flatMap((ms) => [50, 95].map((p) => shown(percentile(ms, p))));
      say(
        `| \`${column.slice(VECTOR_COLUMN_PREFIX.length).replace(/_[0-9a-f]{12}$/, "")}\` | ${(await tables.documents.countRows(has)).toLocaleString("en-US")} | ${cells.join(" | ")} | ${(ms / 1000).toFixed(1)} s | ${Math.round(peak / 1e6)} MB |`,
      );
    }
    return lines;
  } finally {
    db.close();
  }
}

/** Builds a space's index again in a new process, for its memory alone. */
async function buildAlone(dir: string, table: string, column: string) {
  const args = [import.meta.filename, "--dir", dir, "--table", table, "--build", column];
  const { stdout } = await promisify(execFile)(process.execPath, args);
  return JSON.parse(stdout) as { ms: number; peak: number };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { dir: { type: "string" }, table: { type: "string" }, build: { type: "string" } },
  });
  if (!values.dir) throw new Error("Give --dir, a copy of an index folder that nothing else uses.");
  if (values.build && values.table) {
    const table = await (await lancedb.connect(values.dir)).openTable(values.table);
    const config = vectorIndexOf(lancedb);
    const ms = await elapsed(() => table.createIndex(values.build!, { config, replace: true }));
    console.log(JSON.stringify({ ms, peak: process.resourceUsage().maxRSS * 1024 }));
  } else await indexes(values.dir);
}
