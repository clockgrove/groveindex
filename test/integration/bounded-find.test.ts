import assert from "node:assert/strict";
import test from "node:test";
import { Query } from "@lancedb/lancedb";
import { rankedLists } from "../../src/find.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Row, Store } from "../../src/store.ts";
import { cleanup, openEngine, tempDir } from "../helpers/fixture.ts";
import { folderSource } from "../helpers/source.ts";

const fields = { release: "version" } as const;
const embedder = new ScriptedEmbedder(4);

function row(n: number): Row {
  const id = String(n).padStart(5, "0");
  return {
    key: `t:${id}#main`,
    tree: "t",
    path: id,
    id,
    uri: `doc://${id}`,
    sha256: id,
    view: "main",
    viewKind: "image",
    text: "stone",
    fields: { release: `v${n}` },
    vectors: {},
  };
}

for (const name of ["LanceDB", "memory"]) {
  test(`${name} bounds find pages and keeps late views and versions`, async () => {
    const dir = await tempDir("store");
    const store: Store =
      name === "memory"
        ? new MemoryStore()
        : await LanceStore.open(dir, { embedders: [embedder], fields });
    const index = await openEngine({
      dir,
      store,
      fields,
      embedder,
      source: folderSource(dir),
      tree: "t",
      readOnly: true,
    });
    const collect = Query.prototype.toArray;
    const iterate = Query.prototype[Symbol.asyncIterator];
    try {
      for (let start = 4096; start > 0; start -= 512) {
        await store.upsert(Array.from({ length: 512 }, (_, i) => row(start - i)));
      }
      const own = row(256);
      await store.upsert([
        { ...own, key: "t:00256##text", viewKind: "text", text: "whole document" },
      ]);
      await store.optimize();

      const plans: Promise<string>[] = [];
      Query.prototype[Symbol.asyncIterator] = function () {
        plans.push(this.analyzePlan());
        return iterate.call(this);
      };
      const scan = store.scan?.bind(store);
      let visited = 0;
      if (scan)
        store.scan = async function* (filter, o) {
          for await (const page of scan(filter, o)) {
            assert.ok(page.length <= 256);
            visited += page.length;
            yield page;
          }
        };
      const names = store.names?.bind(store);
      if (names)
        store.names = async function* (filter) {
          for await (const page of names(filter)) {
            visited += page.length;
            yield page;
          }
        };
      Query.prototype.toArray = async function (options) {
        const rows = await collect.call(this, options);
        assert.ok(rows.length <= 256);
        return rows;
      };
      let candidates = 0;
      let largest = 0;
      const query = store.query.bind(store);
      store.query = async (q) => {
        assert.ok(q.limit <= 256);
        for (const term of q.filter ?? [])
          if (term.op === "in") {
            assert.ok(term.value.length <= 256);
            candidates += term.value.length;
            largest = Math.max(largest, term.value.length);
          }
        return query(q);
      };
      const first = await index.find({ limit: 256 });
      assert.equal(first.hits.length, 256);
      assert.equal(first.hits.at(-1)?.id, "00256");
      assert.equal(first.hits.at(-1)?.media, "image");
      assert.equal(first.hits.at(-1)?.text, "stone");
      assert.equal(visited, 4097 + 256, "every name, then the listed rows");
      if (name === "LanceDB") {
        // One read of every row's name, then the listed rows alone.
        assert.equal(plans.length, 2);
        assert.match((await plans[1]) as string, /output_rows=256,/);
        const plan = (await plans[0]) as string;
        assert.doesNotMatch(plan, /SortExec|TopK/);
        assert.match(plan, /rows_scanned=4\.10 K,/);
        Query.prototype[Symbol.asyncIterator] = iterate;
      }

      const where = ["release>v4092", "release<v10000"];
      for (const words of [undefined, "stone"]) {
        const result = await index.find({ where, words, limit: 3 });
        assert.deepEqual(
          result.hits.map((h) => h.id),
          ["04093", "04094", "04095"],
        );
      }
      // LanceDB ranks on names, so the search with words reads its hits too.
      assert.equal(visited, 3 * 4097 + 256 + 3 + (name === "LanceDB" ? 3 : 0));

      candidates = 0;
      largest = 0;
      let peak = 0;
      const [pool] = await rankedLists(
        [{ store, filter: [{ field: "release", op: ">", value: "v0" }] }],
        [{ signal: "words-fulltext", query: { text: "stone", limit: 3 } }],
        fields,
        (size) => {
          peak = Math.max(peak, size);
        },
      );
      assert.equal(peak, 256 + 3);
      assert.equal(largest, 256);
      assert.equal(candidates, 4097);
      assert.deepEqual(
        pool?.map((h) => h.row.id),
        ["00001", "00002", "00003"],
      );
    } finally {
      Query.prototype[Symbol.asyncIterator] = iterate;
      Query.prototype.toArray = collect;
      await index.close();
      await cleanup(dir);
    }
  });
}

test("limited LanceDB find preserves JavaScript key order for supplementary characters", async () => {
  const dir = await tempDir("store");
  const store = await LanceStore.open(dir, { embedders: [embedder], fields });
  const index = await openEngine({
    dir,
    store,
    fields,
    embedder,
    source: folderSource(dir),
    tree: "t",
    readOnly: true,
  });
  try {
    const first = "\u{10000}";
    await store.upsert(
      ["\ue000", first].map((id) => ({ ...row(1), id, path: id, key: `t:${id}#main` })),
    );
    assert.equal((await index.find({ limit: 1 })).hits[0]?.id, first);
    assert.equal((await store.query({ limit: 1 }))[0]?.row.id, first);
  } finally {
    await index.close();
    await cleanup(dir);
  }
});
