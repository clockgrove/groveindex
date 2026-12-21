import assert from "node:assert/strict";
import test from "node:test";
import { Query } from "@lancedb/lancedb";
import { rankedLists, SearchIndex } from "../src/find.ts";
import { LanceStore } from "../src/lance-store.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Row } from "../src/store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { folderSource } from "./helpers/source.ts";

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
    const store =
      name === "memory"
        ? new MemoryStore(fields)
        : await LanceStore.open(dir, { embedders: [embedder], fields });
    const index = await SearchIndex.open({
      dir,
      store,
      fields,
      embedder,
      source: folderSource(dir),
      tree: "t",
      readOnly: true,
    });
    const collect = Query.prototype.toArray;
    try {
      for (let start = 4096; start > 0; start -= 512) {
        await store.upsert(Array.from({ length: 512 }, (_, i) => row(start - i)));
      }
      const own = row(256);
      await store.upsert([
        { ...own, key: "t:00256##text", viewKind: "text", text: "whole document" },
      ]);
      await store.optimize();

      let fullPages = 0;
      Query.prototype.toArray = async function (options) {
        const rows = await collect.call(this, options);
        assert.ok(rows.length <= 256);
        if (rows.length === 256) fullPages++;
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
      if (name === "LanceDB") assert.equal(fullPages, 2);

      const where = ["release>v4092", "release<v10000"];
      for (const words of [undefined, "stone"]) {
        const result = await index.find({ where, words, limit: 3 });
        assert.deepEqual(
          result.hits.map((h) => h.id),
          ["04093", "04094", "04095"],
        );
      }
      if (name === "LanceDB") assert.equal(fullPages, 34);

      candidates = 0;
      largest = 0;
      const [pool] = await rankedLists(
        [{ store, filter: [{ field: "release", op: ">", value: "v0" }] }],
        [{ signal: "words-fulltext", query: { text: "stone", limit: 3 } }],
        fields,
      );
      assert.equal(largest, 256);
      assert.equal(candidates, 4097);
      assert.deepEqual(
        pool?.map((h) => h.row.id),
        ["00001", "00002", "00003"],
      );
    } finally {
      Query.prototype.toArray = collect;
      index.close();
      await cleanup(dir);
    }
  });
}
