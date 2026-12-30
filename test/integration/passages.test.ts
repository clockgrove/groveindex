import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { findAcross } from "../../src/find-across.ts";
import { createKey } from "../../src/keys.ts";
import { isDocumentTextRow, TEXT_VIEW } from "../../src/indexer.ts";
import { contextOf } from "../../src/search-page.ts";
import { startServer } from "../../src/server.ts";
import type { Row } from "../../src/store.ts";
import { closeIndex, indexFolder, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const made: string[] = [];
let store: string;
const opened: Index[] = [];
const filler = (n: number) => `Unrelated words about harbour ${n}. `.repeat(40);
const LONG = [
  "# Contract",
  ...["notice by letter", "notice by courier", "notice by telegram"].flatMap((how, i) => [
    `## Part ${i}\n\nThe granite supplier gives ${how}.`,
    `## Filler ${i}\n\n${filler(i)}`,
  ]),
].join("\n\n");

async function folder(files: Record<string, string>, collection = "default") {
  const dir = await tempDir("passages");
  const state = await tempDir("passages-state");
  made.push(dir, state);
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  const index = await openSurfaceIndex({
    folder: dir,
    index: store,
    embedder: "scripted",
    collection,
  });
  opened.push(index);
  await indexFolder(index, dir, { state });
  return { dir, index };
}

let one: Awaited<ReturnType<typeof folder>>;
let two: Awaited<ReturnType<typeof folder>>;

before(async () => {
  store = await tempDir("passages-store");
  made.push(store);
  one = await folder({ "long.md": LONG, "short.md": "A granite tower with no more to say." });
  two = await folder({ "other.md": LONG.replaceAll("supplier", "mason") }, "second");
});

after(async () => {
  for (const index of opened) await closeIndex(index);
  await cleanup(...made);
});

const letters = (texts: (string | undefined)[]) =>
  texts.flatMap((text) => /notice by (\w+)/.exec(text ?? "")?.[1] ?? []).toSorted();

it("a hit lists the places that matched, its own first", async () => {
  const words = "granite notice";
  const plain = await one.index.find({ words, mode: "keyword" });
  assert.ok(plain.hits.every((hit) => !("passages" in hit)));
  const { hits } = await one.index.find({ words, mode: "keyword", passages: 3 });
  assert.deepEqual(
    hits.map(({ passages: _, ...hit }) => hit),
    plain.hits,
    "asking for passages changes nothing else",
  );
  const long = hits.find((hit) => hit.id === "long.md")!;
  assert.equal(long.passages?.length, 3);
  assert.deepEqual(letters(long.passages!.map((p) => p.text)), ["courier", "letter", "telegram"]);
  assert.equal(new Set(long.passages!.map((p) => JSON.stringify(p.anchor))).size, 3);
  assert.equal(long.passages![0]!.view, long.view);
  assert.equal(long.passages![0]!.text, long.text);
  const [, ...rest] = long.passages!.map((p) => p.score);
  assert.deepEqual(
    rest,
    rest.toSorted((a, b) => b - a),
  );
});

it("the number is a limit, and out of range it is refused", async () => {
  const { hits } = await one.index.find({ words: "granite notice", passages: 1 });
  for (const hit of hits) assert.equal(hit.passages?.length, 1);
  for (const passages of [0, 21, 1.5]) {
    await assert.rejects(one.index.find({ words: "granite", passages }), { code: "invalid_input" });
  }
});

it("without words or examples a hit lists its own place", async () => {
  const { hits } = await one.index.find({ passages: 5 });
  assert.equal(hits.length, 2);
  for (const hit of hits)
    assert.deepEqual(
      hit.passages?.map((p) => p.view),
      [hit.view],
    );
});

it("several indexes answer with passages of the hits returned", async () => {
  const { hits } = await findAcross([one.index, two.index], {
    words: "granite notice",
    passages: 3,
    limit: 2,
  });
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.ok(hit.passages!.length >= 1);
    assert.equal(hit.passages![0]!.view, hit.view);
  }
  const other = await findAcross([one.index, two.index], { words: "mason notice", passages: 3 });
  const found = other.hits.find((hit) => hit.id === "other.md")!;
  assert.deepEqual(letters(found.passages!.map((p) => p.text)), ["courier", "letter", "telegram"]);
});

it("a server passes passages on and names no path", async () => {
  const { secret, entry } = createKey({ scope: "read", label: "test" });
  const server = await startServer({ indexes: [one.index, two.index], keys: [entry], port: 0 });
  try {
    const client = (collection: string) =>
      new GroveIndexClient({ url: server.url, key: secret, collection });
    const [first, second] = [client("default"), client("second")];
    const query = { words: "granite notice", passages: 2 };
    const answers = {
      find: await first.find(query),
      together: await findAcross([first, second], query),
      get: await first.get({ id: "long.md" }),
      list: await first.list(),
    };
    assert.equal(answers.find.hits.find((h) => h.id === "long.md")?.passages?.length, 2);
    assert.equal(answers.together.hits[0]?.passages?.length, 2);
    assert.equal(answers.get?.uri, "long.md");
    for (const [name, answer] of Object.entries(answers)) {
      const text = JSON.stringify(answer);
      for (const path of [one.dir, two.dir, "file:"]) assert.ok(!text.includes(path), name);
    }
    assert.match((await one.index.get({ id: "long.md" }))!.uri, /^file:/, "the library keeps it");
  } finally {
    await server.close();
  }
});

const spans = (hit: { context?: { text: string; offset: number }[] }) => hit.context ?? [];

it("a hit's context is the sections of its matches, once each, in reading order", async () => {
  const words = "granite notice";
  const plain = await one.index.find({ words, mode: "keyword" });
  const { hits } = await one.index.find({ words, mode: "keyword", context: 700 });
  assert.deepEqual(
    hits.map(({ context: _, ...hit }) => hit),
    plain.hits,
    "asking for context changes nothing else",
  );
  const long = hits.find((hit) => hit.id === "long.md")!;
  assert.deepEqual(
    spans(long).map(({ text }) => /notice by (\w+)/.exec(text)?.[1]),
    ["letter", "courier", "telegram"],
  );
  const whole = (await one.index.get({ id: "long.md", text: {} }))!.text!.content;
  for (const { text, offset } of spans(long)) {
    assert.equal(whole.slice(offset, offset + text.length), text);
    assert.ok(!text.includes("harbour"), "stays inside its section");
  }
  assert.deepEqual(await one.index.find({ words, mode: "keyword", context: 0 }), plain);
});

it("context keeps to its limit, and out of range it is refused", async () => {
  for (const context of [20, 60, 120, 5000]) {
    const { hits } = await one.index.find({ words: "granite notice", context });
    for (const hit of hits) {
      const length = spans(hit).reduce((n, { text }) => n + text.length, 0);
      assert.ok(length > 0 && length <= context, `${hit.id}: ${length} of ${context}`);
    }
  }
  for (const context of [-1, 1.5, 200_001]) {
    await assert.rejects(one.index.find({ words: "granite", context }), { code: "invalid_input" });
  }
});

it("context comes from several indexes and over the wire", async () => {
  const { secret, entry } = createKey({ scope: "read", label: "test" });
  const server = await startServer({ indexes: [one.index, two.index], keys: [entry], port: 0 });
  try {
    const [first, second] = ["default", "second"].map(
      (collection) => new GroveIndexClient({ url: server.url, key: secret, collection }),
    );
    const query = { words: "mason notice", context: 700 };
    const local = await findAcross([one.index, two.index], query);
    const remote = await findAcross([first!, second!], query);
    for (const { hits } of [local, remote]) {
      const other = hits.find((hit) => hit.id === "other.md")!;
      assert.equal(spans(other).length, 3);
    }
  } finally {
    await server.close();
  }
});

const row = (view: string, text: string, anchor?: Row["anchor"], viewKind = "text") =>
  ({ key: view, tree: "t", path: "p", id: "d", view, viewKind, text, anchor }) as Row;

it("context widens to the page, or to neighbours without one, and serves images and sound", () => {
  const rows = [
    row("m0", "one", { page: 1 }),
    row("m1", "two", { page: 2 }),
    row("m2", "three", { page: 2 }),
    row("m3", "four", { page: 3 }),
  ];
  const read = (matched: Row[], limit = 100, from = rows) =>
    contextOf(from, matched, "", limit, false).map((c) => c.text);
  assert.deepEqual(read([rows[2]!]), ["two\n\nthree"]);
  assert.deepEqual(read([rows[2]!, rows[1]!]), ["two\n\nthree"], "one page, returned once");
  assert.deepEqual(read([rows[3]!, rows[0]!]), ["one", "four"]);
  assert.deepEqual(read([row("i0", "", { page: 2 }, "image")]), ["two\n\nthree"]);
  assert.deepEqual(read([row("i1", "", { page: 9 }, "image")]), []);
  const plain = ["one", "two", "three"].map((text, i) => row(`m${i}`, text));
  assert.deepEqual(read([plain[1]!], 100, plain), ["one\n\ntwo\n\nthree"]);
  assert.deepEqual(read([plain[1]!], 11, plain), ["two\n\nthree"]);
  const said = [0, 5, 10].map((startS) =>
    row(`t${startS}`, `at ${startS}`, { startS, endS: startS + 5 }, "transcript"),
  );
  const heard = row("a1", "", { startS: 6, endS: 7 }, "audio");
  assert.deepEqual(read([heard], 6, said), ["at 5"]);
});

it("a passage longer than the limit is cut around the words, between words", () => {
  const long = `${"alpha beta ".repeat(20)}granite ${"gamma delta ".repeat(20)}`.trim();
  const rows = [row("m0", long, { page: 1 })];
  const [piece, ...rest] = contextOf(rows, rows, "granite", 60, false);
  assert.equal(rest.length, 0);
  assert.ok(piece!.text.length <= 60 && piece!.text.includes("granite"));
  assert.match(piece!.text, /^(alpha|beta) .* (gamma|delta)$/);
  assert.equal(long.slice(piece!.offset, piece!.offset + piece!.text.length), piece!.text);
  const word = [row("m0", "x".repeat(50))];
  assert.deepEqual(contextOf(word, word, "", 10, false), [{ text: "x".repeat(10), offset: 0 }]);
});

it("a match in text no passage covers brings that text", () => {
  const text = "Important introductory answer.\n\nSection contents.";
  const own = { ...row("", text), key: `t:p#${TEXT_VIEW}` } as Row;
  assert.ok(isDocumentTextRow(own));
  const views = [row("m0", "Section contents.", { page: 1 })];
  const read = (words: string, rows = [own, ...views]) =>
    contextOf(rows, [own], words, 100, false).map((c) => c.text);
  assert.deepEqual(read("introductory"), [text]);
  assert.deepEqual(read("contents"), ["Section contents."]);
  const said = row("t0", "Spoken words.", { startS: 0, endS: 5 }, "transcript");
  assert.ok(read("introductory", [own, said])[0]!.startsWith("Important introductory answer."));
});
