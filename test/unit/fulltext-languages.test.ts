import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { plainWords } from "../../src/portable.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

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
  { id: "enter", markdown: "Do not enter. Not now, not ever, not here." },
  { id: "resume", markdown: "Send your résumé to Nestlé" },
  { id: "rice", markdown: "ผมชอบกินข้าวผัด" },
  { id: "hi", markdown: "नमस्ते दुनिया" },
  { id: "fa", markdown: "من می‌خواهم بروم" },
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
    it("finds words in languages without spaces or with marks", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("天気"), ["ja", "tokyo"]);
        assert.deepEqual(await ids("雨"), ["ja"]);
        assert.deepEqual(await ids("数据库"), ["zh"]);
        assert.deepEqual(await ids("날씨"), ["ko"]);
        assert.deepEqual(await ids("อากาศ"), ["th"]);
        assert.deepEqual(await ids("ข้าว"), ["rice"]);
        assert.deepEqual(await ids("नमस्ते"), ["hi"]);
        assert.deepEqual(await ids("می‌خواهم"), ["fa"]);
        assert.deepEqual(await ids("می"), []);
      } finally {
        await index.close();
      }
    });

    it("finds a query made only of stop words, and ignores stop words beside another word", async () => {
      const { index, ids } = await open(kind);
      try {
        const { hits } = await index.find({ words: "to be or not to be", mode: "keyword" });
        assert.equal(hits[0]?.id, "be");
        assert.deepEqual(await ids("the who"), ["who"]);
        assert.deepEqual(await ids("isn't the wifi"), ["wifi", "wifi2"]);
      } finally {
        await index.close();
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
        await index.close();
      }
    });

    it("finds the words of a dotted file name or path, as before", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("song"), ["file"]);
        assert.deepEqual(await ids("mp3"), ["file"]);
        assert.deepEqual(await ids("harbour"), ["file"]);
      } finally {
        await index.close();
      }
    });

    it("finds a word with an accent", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("résumé"), ["resume"]);
        assert.deepEqual(await ids("resume nestle"), ["resume"]);
      } finally {
        await index.close();
      }
    });

    it("still matches quoted phrases", async () => {
      const { index, ids } = await open(kind);
      try {
        assert.deepEqual(await ids("guest wifi"), ["wifi", "wifi2"]);
        assert.deepEqual(await ids('"guest wifi"'), ["wifi"]);
        assert.deepEqual(await ids('"天気は雨"'), ["ja"]);
      } finally {
        await index.close();
      }
    });
  });
}

// Each query, and the words it searches for.
const TELLING: [string, string][] = [
  ["men at work", "men work"],
  ["door is jammed", "door jammed"],
  ["who will die in the war", "will die war"],
  ["Men in Black", "Men Black"],
  ["war machine", "war machine"],
  ["to be or not to be", "to be or not to be"],
  ["De La Soul", "De La Soul"],
  ["Paul de Man", "Paul de Man"],
  ["São Paulo e Rio", "Sao Paulo e Rio"],
  ["mot de passe", "mot de passe"],
  ["en iyi son", "en iyi son"],
  ["¿Cuál es el faro de la isla?", "faro isla"],
  ["Wo ist der Schlüssel für die Garage?", "Schlussel Garage"],
  ["l'histoire de l'art est dans le musée", "histoire art est musee"],
];

for (const kind of ["a folder", "memory"] as const) {
  it(`drops the common words of a query's own language, in ${kind}`, async () => {
    const { index } = await open(kind);
    try {
      // A document for each word of the queries: the hits are the words searched for.
      const words = [...new Set(TELLING.flatMap(([query]) => plainWords(query).split(" ")))];
      await index.put(words.map((word) => ({ id: `word-${word}`, markdown: word })));
      const found = async (words: string) => {
        const { hits } = await index.find({ words, mode: "keyword", limit: 50 });
        return hits.map(({ id }) => id).filter((id) => id.startsWith("word-"));
      };
      for (const [query, telling] of TELLING) {
        const each = await Promise.all(telling.split(" ").map((word) => found(word)));
        assert.deepEqual((await found(query)).sort(), [...new Set(each.flat())].sort(), query);
      }
    } finally {
      await index.close();
    }
  });
}

describe("the full-text index of a folder", () => {
  it("stems English words", async () => {
    const { index, ids } = await open("a folder");
    try {
      assert.deepEqual(await ids("run"), ["run"]);
    } finally {
      await index.close();
    }
  });

  it("splits words the same way once an index is built again", async () => {
    const { index, ids } = await open("a folder");
    try {
      await index.remove("zh");
      await index.finishRemoval();
      assert.deepEqual(await ids("天気"), ["ja", "tokyo"]);
      await index.sync({ documents: [], rebuild: true });
      assert.deepEqual(await ids("天気"), ["ja", "tokyo"]);
      assert.deepEqual(await ids("the who"), ["who"]);
    } finally {
      await index.close();
    }
  });

  it("drops stop words after it splits a word at punctuation", async () => {
    const { index, ids } = await open("a folder");
    try {
      await index.put([
        { id: "tests", markdown: "End-to-end tests run nightly" },
        { id: "to", markdown: "A letter to a friend" },
      ]);
      assert.deepEqual(await ids("end-to-end tests"), ["tests"]);
    } finally {
      await index.close();
    }
  });
});
