import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { after, describe, it } from "node:test";
import { connect, Index } from "@lancedb/lancedb";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const KEY = "groveindex:fulltext";
const DOCS = [
  { id: "ja", markdown: "明日の天気は雨です" },
  { id: "zh", markdown: "这个数据库很快" },
  { id: "ko", markdown: "서울 날씨 좋다" },
  { id: "th", markdown: "วันนี้อากาศดีมาก" },
  { id: "who", markdown: "The Who played live" },
  { id: "be", markdown: "To be, or not to be" },
  { id: "run", markdown: "She was running home" },
  { id: "wifi", markdown: "Our guest wifi password is on a fridge." },
  { id: "wifi2", markdown: "Wifi for each guest is slow." },
  { id: "file", markdown: "Attached: song.mp3 and plans/harbour.txt" },
  { id: "tokyo", markdown: "東京都の明日の天気はどうですか" },
];

async function open(kind: "a folder" | "memory") {
  const dir = await tempDir("fulltext-languages");
  dirs.push(dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
    ...(kind === "memory" && { store: { memory: true } }),
  });
  await index.put(DOCS);
  const ids = async (words: string) =>
    (await index.find({ words, mode: "keyword" })).hits.map((h) => h.id).sort();
  return { index, dir, ids };
}

for (const kind of ["a folder", "memory"] as const) {
  describe(`keyword search, in ${kind}`, () => {
    it("finds Chinese, Japanese, Korean and Thai words", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("天気"), ["ja", "tokyo"]);
        assert.deepEqual(await ids("雨"), ["ja"]);
        assert.deepEqual(await ids("数据库"), ["zh"]);
        assert.deepEqual(await ids("날씨"), ["ko"]);
        assert.deepEqual(await ids("อากาศ"), ["th"]);
      } finally {
        index.close();
      }
    });

    it("finds a query made only of stop words, and ignores stop words beside another word", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("to be or not to be"), ["be"]);
        assert.deepEqual(await ids("the who"), ["who"]);
        if (kind === "a folder") assert.deepEqual(await ids("the wifi"), ["wifi", "wifi2"]);
      } finally {
        index.close();
      }
    });

    it("keeps a long unspaced clause beside another word", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("東京都の明日の天気はどうですか 雨"), ["ja", "tokyo"]);
        assert.deepEqual(await ids("東京都の明日の天気はどうですか wifi"), [
          "ja",
          "tokyo",
          "wifi",
          "wifi2",
        ]);
      } finally {
        index.close();
      }
    });

    it("finds the words of a dotted file name or path, as before", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("song"), ["file"]);
        assert.deepEqual(await ids("mp3"), ["file"]);
        assert.deepEqual(await ids("harbour"), ["file"]);
      } finally {
        index.close();
      }
    });

    it("still matches quoted phrases", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("guest wifi"), ["wifi", "wifi2"]);
        assert.deepEqual(await ids('"guest wifi"'), ["wifi"]);
        assert.deepEqual(await ids('"天気は雨"'), ["ja"]);
      } finally {
        index.close();
      }
    });
  });
}

describe("the full-text index of a folder", () => {
  it("stems English words", async () => {
    const { index, ids } = await open("a folder");
    try {
      assert.deepEqual(await ids("run"), ["run"]);
    } finally {
      index.close();
    }
  });

  it("records its settings, and a table without a record keeps its old ones until rebuilt", async () => {
    const { index, dir, ids } = await open("a folder");
    const db = await connect(dir);
    try {
      const name = (await readdir(dir))
        .find((n) => n.startsWith("rows_"))!
        .slice(0, -".lance".length);
      const table = await db.openTable(name);
      const record = async () => {
        await table.checkoutLatest();
        const field = (await table.schema()).fields.find((f) => f.name === "_searchText")!;
        return JSON.parse(field.metadata.get(KEY) ?? "null");
      };
      assert.partialDeepStrictEqual(await record(), {
        baseTokenizer: "icu/split",
        removeStopWords: false,
        stem: true,
      });

      await table.updateFieldMetadata([{ path: "_searchText", metadata: { [KEY]: null } }]);
      await table.createIndex("_searchText", {
        config: Index.fts({ withPosition: true }),
        replace: true,
      });
      assert.equal(await record(), null);
      assert.deepEqual(await ids("天気"), []);

      await index.remove("zh");
      assert.equal(await record(), null);
      assert.deepEqual(await ids("天気"), []);

      await index.sync({ documents: [], rebuild: true });
      assert.deepEqual(await ids("天気"), ["ja", "tokyo"]);
      assert.partialDeepStrictEqual(await record(), { baseTokenizer: "icu/split" });
    } finally {
      db.close();
      index.close();
    }
  });
});
