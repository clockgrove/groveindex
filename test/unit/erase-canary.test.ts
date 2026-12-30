import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Table } from "@lancedb/lancedb";
import { normalize } from "../../src/embedder.ts";
import { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { FilterTerm } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const WORD = "zebrafishpassphrase";

const timeout = 600_000;

/** Vectors with no two numbers alike, so a part of one is found in no other. */
class DenseEmbedder extends ScriptedEmbedder {
  override async embedTexts(texts: string[]) {
    return texts.map((text) => {
      const bytes = createHash("shake256", { outputLength: 4 * this.dimension }).update(text);
      const numbers = new Uint32Array(new Uint8Array(bytes.digest()).buffer);
      return normalize(Float32Array.from(numbers, (n) => n / 2 ** 32 - 0.5));
    });
  }
}
const embedder = new DenseEmbedder(256);

/** Every file or object of a store: its name and its bytes. */
type Everything = () => Promise<{ name: string; bytes: Buffer }[]>;

async function place(t: TestContext) {
  const dir = await tempDir("canary");
  const everything: Everything = async () => {
    const found = [];
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      // A lock file, or the journal that is beside it while it is held.
      if (!entry.isFile() || /\.lock(-journal)?$/.test(entry.name)) continue;
      const name = join(entry.parentPath, entry.name);
      // The ledger's files are read by another process: closing one here would drop its locks.
      const bytes = entry.name.startsWith("ledger.db")
        ? spawnSync("cat", [name], { maxBuffer: 1 << 30 }).stdout
        : await readFile(name);
      found.push({ name, bytes });
    }
    return found;
  };
  const index = (await openIndex({
    backend: "local",
    dir,
    collection: "notes",
    embedder,
    fields: { owner: "string" },
  })) as LocalIndex;
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return { index, everything, dir };
}

/** The forms bytes can take in a file: as they are, and in base64 at each of its three offsets. */
function forms(bytes: Buffer): Buffer[] {
  const encoded = [0, 1, 2].map((skip) => {
    const whole = bytes.subarray(skip, skip + Math.floor((bytes.length - skip) / 3) * 3);
    return Buffer.from(whole.toString("base64"));
  });
  return [bytes, ...encoded];
}

/** The names of the files that hold any of these texts, or a part of any of these vectors. */
async function holding(everything: Everything, texts: string[], vectors: Float32Array[]) {
  const wanted = [
    ...texts.flatMap((text) => forms(Buffer.from(text))),
    ...vectors.flatMap((v) => {
      const bytes = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      return forms(bytes.subarray(0, 32));
    }),
  ];
  return (await everything())
    .filter(({ bytes }) => wanted.some((form) => bytes.includes(form)))
    .map(({ name }) => name);
}

const notes = (length: number) =>
  Array.from({ length }, (_, i) => ({
    id: `note-${i}`,
    markdown: `an ordinary note ${i} about bridges`,
    fields: { owner: "ordinary" },
  }));
const ordinary = notes(30);

/** Whether the vectors have an index, which holds copies of them. */
async function _indexed(index: LocalIndex) {
  const { store } = index as unknown as {
    store: { layout: { rowsName: string }; table(name: string, mode: string): Promise<Table> };
  };
  const table = await store.table(store.layout.rowsName, "read");
  return (await table.listIndices()).some(({ indexType }) => indexType === "IvfFlat");
}

test(`a removal in a folder completes by itself once no search can be reading`, {
  timeout,
}, async (t) => {
  const { index, everything } = await place(t);
  await index.put([...ordinary, { id: "gone", markdown: WORD }]);
  const { at } = await index.remove("gone");
  const waiting = await index.finishRemoval();
  assert.equal(waiting.complete, false);
  assert.ok(waiting.since! <= at);
  assert.ok((await holding(everything, [WORD], [])).length > 0, "a search could still read it");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let looks = 0;
  for (; !(await index.finishRemoval()).complete; looks++) {
    assert.ok(looks < 2, "two steps");
    t.mock.timers.tick(121_000);
  }
  assert.ok(looks > 0);
  assert.deepEqual(await holding(everything, [WORD], []), []);
  assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
  // The caller can ask for the ids that are left, or for some of them.
  const ids = async (filter?: FilterTerm[]) =>
    (await index.list({ limit: 1000, ...(filter && { filter }) })).documents.map((d) => d.id);
  assert.equal((await ids()).length, 30);
  assert.deepEqual(await ids([{ field: "id", op: "in", value: ["gone", "note-3"] }]), ["note-3"]);
});

for (const by of ["all", "a filter"])
  test(`a document removed by ${by} while it waits in the queue leaves no copy in a folder`, {
    timeout,
  }, async (t) => {
    const { index, everything } = await place(t);
    const jobs = await index.jobs();
    const { job } = await index.submit({ documents: [{ id: "first", markdown: "bridges" }] });
    await jobs.wait(job);
    await index.remove("first");
    await index.finishRemoval({ now: true });
    const waiting = await index.submit({
      documents: { id: "late", markdown: WORD, fields: { owner: `${WORD}-owner` } },
    });
    await index.controlJob(waiting.job, "pause");
    assert.ok((await holding(everything, [WORD], [])).length > 0);
    // No search would find it, so nothing is removed from the index, and copies are left.
    const { removed, queued, at } = await index.remove(
      by === "all"
        ? { all: true }
        : { filter: [{ field: "owner", op: "=", value: `${WORD}-owner` }] },
    );
    assert.deepEqual([removed, queued], [0, 1]);
    const { removal } = await index.status();
    assert.equal(removal?.complete, false);
    assert.ok(removal.since! <= at);
    assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
    assert.deepEqual(await holding(everything, [WORD], []), []);
    await index.controlJob(waiting.job, "resume");
    assert.deepEqual((await jobs.wait(waiting.job)).superseded, 1);
  });

test(`removed documents and collections leave no copy in a folder`, {
  timeout,
}, async (t) => {
  const { index, everything, dir } = await place(t);
  const texts = [`${WORD}one`, `${WORD}two`, `${WORD}three`, `${WORD}four`];
  const vectors = await embedder.embedTexts(texts);
  const planted = texts.map((markdown, i) => ({
    id: `${WORD}-id-${i}`,
    markdown,
    fields: { owner: `${WORD}-owner-${i}` },
  }));
  await index.put([...ordinary, ...planted.slice(0, 2)]);
  // The third and fourth go through the queue, whose own files hold them too.
  for (const documents of planted.slice(2)) {
    const { job } = await index.submit({ documents });
    await (await index.jobs()).wait(job);
  }
  assert.equal((await index.find({ words: texts[2] })).hits[0]?.id, `${WORD}-id-2`);
  for (const text of texts)
    assert.ok((await holding(everything, [text], [])).length > 0, `${text} was stored`);
  for (const vector of vectors)
    assert.ok((await holding(everything, [], [vector])).length > 0, "its vector was stored");
  assert.deepEqual((await index.status()).removal, { complete: true });

  // One is replaced, the others are removed, by id and by filter.
  await index.put({ id: `${WORD}-id-0`, markdown: "a plain replacement" });
  const { removed, at } = await index.remove([`${WORD}-id-0`, `${WORD}-id-1`, `${WORD}-id-2`]);
  assert.equal(removed, 3);
  const owner = { field: "owner", op: "=" as const, value: `${WORD}-owner-3` };
  assert.equal((await index.remove({ filter: [owner] })).removed, 1);
  const { removal } = await index.status();
  assert.equal(removal?.complete, false);
  assert.ok(removal.since! <= at);

  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual((await index.status()).removal, { complete: true });
  assert.deepEqual(await holding(everything, [WORD], vectors), []);
  assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
  assert.equal((await index.status()).documents, 30);

  // A removal killed after the ledger stopped naming its queue file leaves the file behind.
  const stray = join(dir, "queue", "stray");
  await writeFile(stray, texts[1]!);
  assert.equal((await index.remove("note-0")).removed, 1);
  assert.equal((await index.finishRemoval({ now: true })).complete, false);
  const old = new Date(Date.now() - 180_000);
  await utimes(stray, old, old);
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(everything, [WORD], vectors), []);
  await index.put(ordinary[0]!);

  // The whole collection goes, with a document that a paused job has yet to index.
  const text = `${WORD}five`;
  const [vector] = await embedder.embedTexts([text]);
  await index.put({ id: `${WORD}-id`, markdown: text });
  const { job } = await index.submit({ documents: { id: `${WORD}-late`, markdown: text } });
  await index.controlJob(job, "pause");
  assert.equal((await index.remove({ all: true })).removed, 31);
  await index.finishRemoval({ now: true });
  assert.deepEqual(await holding(everything, [WORD, "bridges"], [vector!]), []);
  const { documents, ...rest } = await index.status();
  assert.deepEqual([documents, rest.removal], [0, { complete: true }]);
  await index.put({ id: "new", markdown: "a new bridge" });
  assert.equal((await index.find({ words: "bridge" })).hits[0]?.id, "new");
});

test(`a patched value leaves no copy in a folder, and the document keeps every part`, {
  timeout,
}, async (t) => {
  const { index, everything } = await place(t);
  // More parts than a page of rows holds.
  const markdown = Array.from(
    { length: 300 },
    (_, i) => `# Part ${i}\n\n${"About bridges. ".repeat(60)}`,
  );
  await index.put([
    ...ordinary,
    { id: "long", markdown: markdown.join("\n\n"), fields: { owner: WORD } },
  ]);
  const { store } = index as unknown as {
    store: { layout: { rowsName: string }; table(name: string, mode: string): Promise<Table> };
  };
  const parts = async (owner: string) =>
    (await store.table(store.layout.rowsName, "read")).countRows(
      `_row = 'part' AND id = 'long' AND owner = '${owner}'`,
    );
  const before = await parts(WORD);
  assert.ok(before > 256);
  await index.patch({ filter: [{ field: "owner", op: "=", value: WORD }] }, { owner: "someone" });
  assert.equal(await parts("someone"), before);
  assert.deepEqual((await index.status()).removal, { complete: true });
  await index.finishRemoval({ now: true });
  assert.deepEqual(await holding(everything, [WORD], []), []);
  assert.equal(await parts("someone"), before);
});

test(`a removal in a folder that fails part way leaves the write done, and goes on later`, {
  timeout,
}, async (t) => {
  const { index, everything } = await place(t);
  await index.put([...ordinary, { id: "gone", markdown: WORD }]);
  // Fails once the files are written again, and before the indexes are.
  const store = LanceStore.prototype as unknown as { rework(t: Table, step: object): unknown };
  const rework = store.rework;
  const failing = t.mock.method(store, "rework", function (this: unknown, table, step, ...rest) {
    if ("index" in step) throw new Error("interrupted");
    return Reflect.apply(rework, this, [table, step, ...rest]);
  } as typeof rework);
  assert.equal((await index.remove("gone")).removed, 1);
  await assert.rejects(index.finishRemoval({ now: true }), /interrupted/);
  assert.equal((await index.status()).removal?.complete, false);
  assert.equal((await index.status()).documents, 30);
  failing.mock.restore();
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(everything, [WORD], []), []);
  assert.equal((await index.find({ words: "bridges" })).hits.length, 20);
});
