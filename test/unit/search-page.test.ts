import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { findAcross } from "../../src/find-across.ts";
import { LocalIndex } from "../../src/local.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { contextOf } from "../../src/search-page.ts";
import { sha256Hex } from "../../src/source.ts";
import type { StoredRow } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function open(t: TestContext, collection: string, reranker?: Reranker) {
  const dir = await tempDir("search-page");
  const index = await LocalIndex.open({
    dir,
    collection,
    embedder: new ScriptedEmbedder(),
    fields: {},
    ...(reranker && { reranker }),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return index;
}

test("find returns a matched passage and includes the document only on request", async (t) => {
  const index = await open(t, "guide");
  const markdown = await readFile(
    new URL("../fixtures/documents/guide.md", import.meta.url),
    "utf8",
  );
  await index.put({ id: "guide", markdown });
  const query = { words: "zirconium flanges quarter turn" };
  const [hit] = (await index.find(query)).hits;
  assert.equal(
    hit?.text,
    "### Subsection\n\nZirconium flanges require quarter turn tightening before pressure testing.",
  );
  assert.ok(!("documentText" in hit));
  assert.deepEqual((await index.find({ ...query, include: ["documentText"] })).hits, [
    { ...hit, documentText: markdown },
  ]);
});

test("the hits are the same at any limit and page by page, past each ranking's first 100 passages", async (t) => {
  const index = await open(t, "pages");
  const topics = ["lantern", "acorn", "harbour", "glacier", "orchard"];
  await index.put(
    Array.from({ length: 260 }, (_, i) => ({
      id: `d${String(i).padStart(3, "0")}`,
      // Every document its own length, so no two score the same.
      markdown: `${topics[i % 5]} ${"lantern ".repeat(i % 7)}notes, part ${i}. ${"filler ".repeat(i)}`,
    })),
  );
  const words = "lantern notes";
  const ids = async (q: object) => (await index.find({ words, ...q })).hits.map((h) => h.id);
  const all = await ids({ limit: 200 });
  assert.equal(all.length, 200);
  assert.equal(new Set(all).size, 200);
  assert.deepEqual(await ids({ limit: 10 }), all.slice(0, 10));
  assert.deepEqual(await ids({ limit: 20 }), all.slice(0, 20));
  // Page by page through each ranking's first 100 passages and past them.
  const paged: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const found = await index.find({ words, limit: 25, cursor });
    paged.push(...found.hits.map((h) => h.id));
    cursor = found.nextCursor;
  }
  assert.equal(new Set(paged).size, 125);
  assert.deepEqual(paged.slice(0, 100), all.slice(0, 100));
});

test("find restricts signals by mode and applies an inclusive score floor", async (t) => {
  const index = await open(t, "books");
  await index.put([
    { id: "one", markdown: "lantern" },
    { id: "two", markdown: "acorn" },
  ]);
  const words = "lantern";
  const hybrid = await index.find({ words });
  assert.deepEqual(await index.find({ words, mode: "hybrid" }), hybrid);
  assert.deepEqual(
    hybrid.hits[0]?.signals.map((s) => s.signal),
    ["words-text", "words-fulltext"],
  );
  const keyword = await index.find({ words, mode: "keyword" });
  assert.deepEqual(
    keyword.hits.map((h) => [h.id, h.signals.map((s) => s.signal)]),
    [["one", ["words-fulltext"]]],
  );
  const vector = await index.find({ words, mode: "vector" });
  assert.deepEqual(
    vector.hits.map((h) => [h.id, h.signals.map((s) => s.signal)]),
    [
      ["one", ["words-text"]],
      ["two", ["words-text"]],
    ],
  );
  const [top] = vector.hits;
  assert.ok(top);
  assert.deepEqual((await index.find({ words, mode: "vector", minScore: top.score })).hits, [top]);
  await assert.rejects(index.find({ words, cursor: "bad" }), { code: "invalid_input" });
  await assert.rejects(index.find({ words, mode: "keyword", like: { id: "one" } }), {
    code: "invalid_input",
  });
});

test("findAcross pages merged scores and filters after fusion", async (t) => {
  const indexes = await Promise.all(["a", "b"].map((name) => open(t, name)));
  for (const index of indexes)
    await index.put([
      { id: "one", markdown: "lantern" },
      { id: "two", markdown: "lantern" },
    ]);
  const query = { words: "lantern", mode: "keyword" as const, limit: 2 };
  const first = await findAcross(indexes, query);
  assert.ok(first.nextCursor);
  const second = await findAcross(indexes, { ...query, cursor: first.nextCursor });
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual(
    [...first.hits, ...second.hits].map((h) => [h.collection, h.id, h.rank]),
    [
      ["a", "one", 1],
      ["a", "two", 2],
      ["b", "one", 3],
      ["b", "two", 4],
    ],
  );
  assert.deepEqual(
    (await findAcross(indexes, { ...query, minScore: 1 / 61 })).hits,
    first.hits.slice(0, 1),
  );
});

test("find bounds text-only excerpts around the match", async (t) => {
  const index = await open(t, "books");
  const text = "plain ".repeat(200) + "zirconium";
  await syncText(index, text);
  const query = { words: "zirconium", mode: "keyword" as const };
  const [hit] = (await index.find(query)).hits;
  assert.equal(hit?.text, text.slice(-512));
  assert.ok(!("documentText" in hit));
  assert.equal(
    (await index.find({ ...query, include: ["documentText"] })).hits[0]?.documentText,
    text,
  );
});

test("reranker receives full row text before passage selection", async (t) => {
  const calls: string[][] = [];
  const index = await open(
    t,
    "books",
    rerankerOf(async (_, texts) => {
      calls.push(texts);
      return texts.map(() => 1);
    }),
  );
  const text = "priority " + "plain ".repeat(200) + "zirconium";
  await syncText(index, text);
  const [hit] = (await index.find({ words: "zirconium", mode: "keyword" })).hits;
  assert.deepEqual(calls, [[text]]);
  assert.equal(hit?.text, text.slice(-512));
  assert.ok(!("documentText" in hit));
});

async function syncText(index: LocalIndex, text: string, image?: Buffer) {
  await index.sync({
    documents: [
      {
        id: "one",
        uri: "doc://one",
        version: "1",
        text,
        content: {
          sha256: sha256Hex(text),
          views: image
            ? [{ view: "cover", image: image.toString("base64"), sha256: sha256Hex(image) }]
            : [],
        },
      },
    ],
    vectorsBy: [{ id: "scripted", revision: "1" }],
  });
}

test("an image match omits unrelated document text unless included", async (t) => {
  const index = await open(t, "photos");
  const text = "First paragraph.\n\nSecond paragraph.";
  await syncText(index, text, Buffer.from("lantern"));
  const query = { words: "lantern", mode: "vector" as const };
  const [hit] = (await index.find(query)).hits;
  assert.equal(hit?.media, "image");
  assert.ok(!("text" in hit));
  assert.ok(!("documentText" in hit));
  assert.deepEqual((await index.find({ ...query, include: ["documentText"] })).hits, [
    { ...hit, documentText: text },
  ]);
});

test("keyword excerpts locate separate terms when the phrase is absent", async (t) => {
  const index = await open(t, "books");
  const text = "plain ".repeat(200) + "zirconium red flanges";
  await syncText(index, text);
  const [hit] = (await index.find({ words: "zirconium flanges", mode: "keyword" })).hits;
  assert.equal(hit?.text, text.slice(-512));
});

test("text excerpts preserve complete characters at both boundaries", async (t) => {
  const index = await open(t, "books");
  const left = "lantern " + "x".repeat(503);
  const right = "x".repeat(503) + " flanges";
  await syncText(index, left + "🌲" + right);
  for (const [words, expected] of [
    ["lantern", left],
    ["flanges", right],
  ] as const) {
    const [hit] = (await index.find({ words, mode: "keyword" })).hits;
    assert.equal(hit?.text, expected);
  }
});

test("a context cut from a longer passage ends with a whole word, whatever space it holds", () => {
  const cut = (text: string, limit: number) => {
    const row = { tree: "main", path: "a", id: "a", key: "a#p", view: "p", viewKind: "text", text };
    return contextOf([row as StoredRow], [row as StoredRow], "alpha", limit, false);
  };
  assert.deepEqual(cut("alpha beta gamma", 13), [{ text: "alpha beta", offset: 0 }]);
  assert.deepEqual(cut("alphabetagamma", 5), [{ text: "alpha", offset: 0 }]);
  const spaced = `alpha${" ".repeat(150_000)}beta gamma delta`;
  assert.deepEqual(cut(spaced, 150_010), [{ text: `alpha${" ".repeat(150_000)}beta`, offset: 0 }]);
});
