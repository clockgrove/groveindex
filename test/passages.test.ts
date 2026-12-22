import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { findAcross, type Index } from "../src/contract.ts";
import { createKey } from "../src/keys.ts";
import { startServer } from "../src/server.ts";
import { closeIndex, indexFolder, openSurfaceIndex } from "../src/surface.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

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
