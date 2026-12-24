import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isEnglish, isForeign, isForeignPassage } from "../src/common-words.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("a passage is in English by its common words, and not by those another language shares", () => {
  assert.ok(
    isEnglish("The library lends films to its members, and they may keep them for a week."),
  );
  for (const text of [
    "Die Bibliothek verleiht Filme an ihre Mitglieder, und sie dürfen sie eine Woche lang behalten.",
    "La biblioteca presta películas a sus socios, que las pueden tener durante una semana.",
    // Polish has no list of its own, and shares "do" and "to" with English.
    "Biblioteka wypożycza filmy swoim członkom, którzy mogą to oddać dopiero do końca tygodnia.",
    "図書館は会員に映画を貸し出します。",
    "المكتبة تعير الأفلام لأعضائها لمدة أسبوع",
    "const at = rows.findIndex(({ id }) => id === key);",
    "Ada Lovelace, Alan Turing, Grace Hopper",
    "",
  ])
    assert.equal(isEnglish(text), false, text);
});

test("a query is in another language by its script or its common words", () => {
  for (const query of [
    "図書館は何を貸しますか",
    "¿Cuál es el faro de la isla?",
    "Где находится ключ",
  ])
    assert.ok(isForeign(query), query);
  for (const query of ["who lends films", "De La Soul", "findIndex", "São Paulo", "42", ""])
    assert.equal(isForeign(query), false, query);
});

test("a passage is in another language by its letters or its common words, and a table or code is not", () => {
  for (const text of [
    "La biblioteca presta películas a sus socios, que las pueden tener durante una semana.",
    "Biblioteka wypożycza filmy swoim członkom, którzy mogą to oddać dopiero do końca tygodnia.",
    "図書館は会員に映画を貸し出します。",
  ])
    assert.ok(isForeignPassage(text), text);
  for (const text of [
    "| Q1 | 1200 |",
    "const at = rows.findIndex(({ id }) => id === key);",
    "geom_text(x, y, alpha, color) e a o y",
  ])
    assert.equal(isForeignPassage(text), false, text);
});

async function open(t: TestContext, read: string[]) {
  const dir = await tempDir("rerank-language");
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    // Reads English alone, and turns the order it is given round.
    reranker: Object.assign(
      async (_: string, texts: string[]) => {
        read.push(...texts);
        return texts.map((_, i) => i);
      },
      { id: "english", language: "en", headings: true } as const,
    ),
  });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  return index;
}

test("a reranker of one language is given that language alone, and a search in another says it was left out", async (t) => {
  const read: string[] = [];
  const index = await open(t, read);
  await index.put([
    {
      id: "en-1",
      markdown: "# Films\n\nThe [zirconium](/z) films are at the desk of the library.",
    },
    {
      id: "en-2",
      markdown: "The zirconium films are what the members of the library like most of all.",
    },
    {
      id: "de-1",
      markdown: "Die Zirconium Filme sind in der Bibliothek und nicht bei dem Verleih.",
    },
  ]);
  const found = await index.find({ words: "zirconium", mode: "keyword" });
  assert.equal(found.hits.length, 3);
  assert.equal(found.reranked, undefined);
  assert.equal(
    read.some((text) => text.includes("Bibliothek")),
    false,
  );
  // The passage comes as plain text after its heading.
  assert.ok(read.some((text) => text.startsWith("Films") && !text.includes("/z")));

  read.length = 0;
  const foreign = await index.find({ words: "Wo sind die zirconium Filme in der Bibliothek?" });
  assert.deepEqual(foreign.reranked, { by: "english", skipped: "language" });
  assert.deepEqual(read, []);
});
