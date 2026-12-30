import assert from "node:assert/strict";
import { it } from "node:test";
import * as arrow from "apache-arrow";
import * as lancedb from "@lancedb/lancedb";
import { arrowTable } from "../../src/arrow-table.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("a long document's passages are counted over many turns of the process", async (t) => {
  const dir = await tempDir("long-text-turns");
  const turns = new Map<number, number>();
  let turn = 0;
  let indexing = false;
  const embedder = Object.assign(new ScriptedEmbedder(8, { inputs: ["text"] }), {
    passageModel: {
      window: 100,
      count: (input: string) => {
        if (indexing) turns.set(turn, (turns.get(turn) ?? 0) + 1);
        return input.length;
      },
    },
  });
  const index = await LocalIndex.open({ dir, embedder, fields: {} });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  let ticking = true;
  const tick = () => {
    turn++;
    if (ticking) setImmediate(tick);
  };
  tick();
  indexing = true;
  await index.put({ id: "long", markdown: "red lantern river ".repeat(1000) });
  ticking = false;
  assert.ok(turns.size > 200, `${turns.size} turns`);
});

it("the scripted embedder lets others run within one long text", async () => {
  let others = 0;
  const timer = setInterval(() => others++, 0);
  const tick = setImmediate(() => others++);
  await new ScriptedEmbedder(8).embedTexts(["word ".repeat(5000)]);
  clearInterval(timer);
  clearImmediate(tick);
  assert.ok(others > 0);
});

it("vectors copied whole make the table LanceDB makes of them", async () => {
  const { Field, FixedSizeList, Float32, List, Schema, Utf8 } = arrow;
  const item = new Field("item", new Float32(), true);
  const schema = new Schema([
    new Field("key", new Utf8(), false),
    new Field("fixed", new FixedSizeList(2, item), true),
    new Field("list", new List(item), false),
    new Field("tags", new List(new Field("item", new Utf8(), true)), true),
    new Field("undeclared", new Utf8(), true),
    new Field("undeclared vector", new FixedSizeList(2, item), true),
  ]);
  const records = Array.from({ length: 10 }, (_, i) => ({
    key: `k${i}`,
    fixed: i === 3 ? null : new Float32Array([i, 0.1]),
    list: new Float32Array(i).fill(0.3),
    tags: i % 2 ? ["a", `${i}`] : null,
  }));
  const plain = records.map((r) => ({
    ...r,
    fixed: r.fixed && Array.from(r.fixed),
    list: Array.from(r.list),
  }));
  const made = await arrowTable(lancedb, records, schema);
  const rows = (table: arrow.Table) => JSON.stringify(table.toArray());
  const expected = lancedb.makeArrowTable(plain, { schema }) as arrow.Table;
  assert.equal(String(made.schema), String(expected.schema));
  assert.equal(rows(made), rows(expected));
  assert.equal(made.batches.length, 1);
});
