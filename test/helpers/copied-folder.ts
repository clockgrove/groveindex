import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Schema, Utf8 } from "apache-arrow";
import { COPIED, Ledger } from "../../src/ledger.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "./fixture.ts";

const WIDTH = 16;
const vector = (i: number) => Array.from({ length: WIDTH }, (_, j) => Math.sin(i * (j + 1)));
const rows = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `d${from + i}`,
    text: `document ${from + i} about topic${(from + i) % 9}`,
    vec: vector(from + i),
  }));
const schema = new Schema([
  new Field("id", new Utf8(), false),
  new Field("text", new Utf8(), true),
  new Field("vec", new FixedSizeList(WIDTH, new Field("item", new Float32(), true)), true),
]);

const merge = (table: lancedb.Table, data: unknown[]) =>
  table
    .mergeInsert("id")
    .whenMatchedUpdateAll()
    .whenNotMatchedInsertAll()
    .execute(data as never);

/**
 * A table that uses every LanceDB feature the store uses: a full-text, a vector and a key index,
 * merges, deletions, and upkeep that rewrote files and indexes, with rows and deletions since.
 */
export async function everyFeature(dir: string): Promise<lancedb.Table> {
  const db = await lancedb.connect(dir);
  const table = await db.createTable("documents", rows(0, 600), { schema });
  await table.createIndex("text", { config: lancedb.Index.fts() });
  await table.createIndex("vec", {
    config: lancedb.Index.ivfFlat({ distanceType: "cosine", numPartitions: 2 }),
  });
  await table.createIndex("id", { config: lancedb.Index.btree() });
  await merge(table, rows(590, 30));
  await table.delete("id IN ('d5', 'd6')");
  await table.optimize();
  await merge(table, rows(700, 5));
  await table.delete("id = 'd3'");
  // Every table of the folder is copied, whatever it is for.
  const settings = await db.createTable("settings", [{ name: "format", value: "1" }]);
  settings.close();
  return table;
}

/** What searches of every kind answer, and the indexes. */
export async function answers(dir: string): Promise<unknown> {
  const db = await lancedb.connect(dir);
  const tables: Record<string, number> = {};
  for (const name of await db.tableNames()) {
    const other = await db.openTable(name);
    tables[name] = await other.countRows();
    other.close();
  }
  const table = await db.openTable("documents");
  const ids = (found: Record<string, unknown>[]) => found.map(({ id }) => id);
  const found = {
    tables,
    version: await table.version(),
    rows: await table.countRows(),
    words: ids(await table.search("topic7", "fts").limit(1000).toArray()).sort(),
    near: ids(await table.search(vector(7)).limit(5).toArray()),
    key: ids(await table.query().where("id = 'd700'").toArray()),
    gone: await table.countRows("id IN ('d3', 'd5', 'd6')"),
    indexes: (await table.listIndices())
      .map(({ name, indexType }) => `${name}:${indexType}`)
      .sort(),
  };
  table.close();
  return found;
}

/** Every copied table of a folder's ledger, row by row, and the queue files its waiting work names. */
export async function ledgerOf(dir: string): Promise<unknown> {
  const db = new DatabaseSync(join(dir, "ledger.db"), { readOnly: true });
  // The rows, whatever order each ledger wrote them in.
  const tables = Object.keys(COPIED).map((name) =>
    db
      .prepare(`SELECT * FROM ${name}`)
      .all()
      .map((row) => JSON.stringify(row))
      .sort(),
  );
  const files = db
    .prepare("SELECT DISTINCT file FROM documents WHERE state = 'waiting' AND file IS NOT NULL")
    .all()
    .map(({ file }) => String(file));
  db.close();
  const queue = await Promise.all(
    files.map(async (file) => [file, sha256Hex(await readFile(join(dir, file)))]),
  );
  return JSON.parse(JSON.stringify({ tables, queue }));
}

export const stateOf = async (dir: string) => ({
  answers: await answers(dir),
  ledger: await ledgerOf(dir),
});

/** An index folder with a table and a ledger, and `work`, which commits to both. */
export async function copiedFolder(t: TestContext) {
  const dir = await tempDir("copied");
  const table = await everyFeature(dir);
  const ledger = new Ledger(dir);
  let open = true;
  /** Closes the table and the ledger, as the end of the test does. */
  const close = () => {
    if (open) table.close();
    if (open) ledger.close();
    open = false;
  };
  t.after(async () => {
    close();
    await cleanup(dir);
  });
  await mkdir(join(dir, "queue"));
  let round = 0;
  let before: { seqs: number[]; file: string } | undefined;
  /** One save: rows merged and one deleted, a job queued with its queue file, the job before done. */
  const work = async () => {
    round++;
    await merge(table, rows(1000 + round * 10, 3));
    await table.delete(`id = 'd${1000 + round * 10}'`);
    const file = `queue/request-${round}`;
    await writeFile(join(dir, file), `the documents of request ${round}`);
    const queued = ledger.queue({
      job: `job-${round}`,
      collection: "notes",
      documents: [{ id: `n${round}`, kind: "put", fields: { title: `Ünïcode ${round}` } }],
      file,
    });
    if (before) {
      for (const done of ledger.done(before.seqs).files) await rm(join(dir, done));
    }
    before = { seqs: queued!.seqs, file };
  };
  return { dir, table, ledger, work, close };
}
