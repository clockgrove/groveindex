import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Table } from "@lancedb/lancedb";
import type { Queued } from "../src/contract/jobs.ts";
import { CANARY_TEXT } from "../src/canary.ts";
import type { LanceStore } from "../src/lance-store.ts";
import type { Ledger } from "../src/ledger.ts";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { CachedVector } from "../src/store.ts";
import { book } from "./helpers/book.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until, within } from "./helpers/until.ts";
import { LIMITED, REFUSED, workersAi, workersAiEmbedder } from "./helpers/workers-ai.ts";

const timeout = 120_000;
const note = (id: string, text = `The lantern of ${id} is lit.`) => ({ id, markdown: text });
const notes = (count: number) => Array.from({ length: count }, (_, i) => note(`n${i}`));
/** A note of this many passages. */
const long = (passages: number) =>
  Array.from({ length: passages }, (_, i) => `Part ${i}: ${"a quiet harbour ".repeat(50)}`).join(
    "\n\n",
  );

async function setup(t: TestContext, o: Partial<LocalIndexOptions> = {}, dir?: string) {
  const model = await workersAi(t);
  if (!dir) {
    dir = await tempDir("hosted-together");
    cleanupLast(t, dir);
  }
  const embedder = workersAiEmbedder(model.url);
  const index = await LocalIndex.open({ dir, embedder, fields: {}, ...o });
  t.after(() => index.close());
  const { store } = index as unknown as { store: LanceStore };
  const ledger: Ledger = await store.ledger(true);
  /** The requests of documents' texts. */
  const asked = () => model.requests.filter(([text]) => text !== CANARY_TEXT);
  const ids = async () => (await index.list({ limit: 100 })).documents.map(({ id }) => id).sort();
  return { dir, model, index, jobs: await index.jobs(), store, ledger, asked, ids };
}

const vectorsIn = async (store: LanceStore) => {
  const table = await (
    store as unknown as { table(name: string, mode: "read"): Promise<Table | undefined> }
  ).table("vectors", "read");
  return table ? table.countRows("view <> '#canary'") : 0;
};

test("a step sends its short documents to each hosted space in one request, and writes the cache once for it", {
  timeout,
}, async (t) => {
  const local = new ScriptedEmbedder();
  // Beside a local space that takes the texts too.
  const { model, jobs, store, ledger, index, ids } = await setup(t, {
    embedder: local,
    spaces: [workersAiEmbedder((await workersAi(t)).url)],
  });
  assert.equal(model.requests.length, 0);
  const [, hosted] = index.spaces;
  const sizes: number[] = [];
  const embedTexts = hosted!.embedTexts.bind(hosted);
  hosted!.embedTexts = async (texts) => {
    sizes.push(texts.length);
    return embedTexts(texts);
  };
  (jobs as unknown as { now(): number }).now = () => 0;
  /** The writes of the cache beside the commits', by the hosted vectors in each. */
  const writes: number[] = [];
  const together = store.cacheTogether.bind(store);
  store.cacheTogether = async (vectors: Map<string, CachedVector[]>) => {
    const paid = [...vectors].filter(([key]) => key.includes("cloudflare/"));
    writes.push(paid.reduce((sum, [, some]) => sum + some.length, 0));
    return together(vectors);
  };
  const { job } = await jobs.submit({ documents: notes(64) });
  const done = await jobs.wait(job);
  assert.equal(done.committed, 64);
  // The 64 notes, and the index's one test sentence.
  assert.deepEqual(sizes, [64, 1]);
  // A write for each, and one for what the local space made.
  assert.deepEqual(writes, [64, 1, 0]);
  assert.equal((await ids()).length, 64);
  assert.equal((await index.find({ words: "lantern n63", limit: 1 })).hits.length, 1);
  const { counts } = ledger.job(job)!.details as { counts?: { embeddedTexts?: number } };
  // Counted once for each note in each space, and the test sentence.
  assert.equal(counts?.embeddedTexts, 129);
});

test("a document whose text the model refuses fails alone, with its own error", {
  timeout,
}, async (t) => {
  const { model, jobs, ledger, asked, ids } = await setup(t);
  model.answer = async (texts) =>
    texts.some((text) => text.includes("poison")) ? REFUSED : undefined;
  const documents = notes(20);
  documents[7] = note("poison", "A poison lantern.");
  // More tokens than the model reads: refused before it is sent.
  documents[12] = note("dense", "漢字".repeat(450));
  const { job } = await jobs.submit({ documents });
  const done = await jobs.wait(job);
  assert.deepEqual([done.committed, done.failed], [18, 2]);
  assert.deepEqual(Object.fromEntries(done.errors.map(({ id, error }) => [id, error.code])), {
    poison: "invalid_input",
    dense: "invalid_input",
  });
  const details = new Map(ledger.job(job)!.errors.map(({ id, error }) => [id, error.details]));
  assert.equal(details.get("poison")?.status, 400);
  assert.equal(details.get("dense")?.contextTokens, 512);
  assert.deepEqual(
    await ids(),
    documents
      .map(({ id }) => id)
      .filter((id) => id !== "poison" && id !== "dense")
      .sort(),
  );
  // It was refused among others, which were then answered once each, still together.
  const [refused, answered] = [true, false].map((which) =>
    asked().filter((texts) => texts.some((text) => text.includes("poison")) === which),
  ) as [string[][], string[][]];
  assert.ok(refused[0]!.length > 1);
  assert.equal(answered.flat().length, 18);
  assert.ok(answered.length < 9, `${answered.length} requests`);
});

test("a request that fails for a passing reason uses up no try of its documents", {
  timeout,
}, async (t) => {
  const { model, jobs, asked, ledger } = await setup(t);
  // As many passes as a document has tries. The route sends each request three times.
  let limited = 0;
  model.answer = async () => (++limited <= 9 ? LIMITED : limited === 10 ? "drop" : undefined);
  const { job } = await jobs.submit({ documents: notes(3) });
  await until(async () => limited >= 9);
  assert.deepEqual(
    ledger.waiting().map(({ tries }) => tries),
    [0, 0, 0],
  );
  const done = await jobs.wait(job);
  assert.deepEqual([done.committed, done.failed], [3, 0]);
  assert.deepEqual(
    asked()
      .slice(0, 9)
      .map((texts) => texts.length),
    Array(9).fill(3),
  );
});

test("a program killed in a request has the answers before it in the vector cache", {
  timeout,
}, async (t) => {
  const dir = await tempDir("hosted-together-killed");
  cleanupLast(t, dir);
  const model = await workersAi(t);
  const second = Promise.withResolvers<void>();
  model.answer = async () => {
    if (model.requests.length < 2) return undefined;
    second.resolve();
    return new Promise(() => {});
  };
  const text = long(150);
  const helper = join(import.meta.dirname, "helpers/hosted-job.ts");
  const child = spawn(process.execPath, [helper, dir, model.url, text], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = once(child, "close");
  await within(second.promise, "a second request");
  child.kill("SIGKILL");
  await closed;
  const [first, lost] = model.requests as [string[], string[]];
  assert.equal(first.length, 100);

  const next = await setup(t, {}, dir);
  next.jobs.start();
  await until(async () => next.ledger.waiting().length === 0);
  assert.deepEqual(await next.ids(), ["long"]);
  // Only what was under way is paid for again.
  assert.deepEqual(next.asked(), [lost]);
});

test("a document that is removed or saved again beside a request leaves no vector behind", {
  timeout,
}, async (t) => {
  const { model, index, jobs, store, ids } = await setup(t);
  /** Holds the request with this word in it until it is let go. */
  const hold = (word: string) => {
    const began = Promise.withResolvers<void>();
    const held = Promise.withResolvers<undefined>();
    model.answer = async (texts) => {
      if (!texts.some((text) => text.includes(word))) return undefined;
      began.resolve();
      return held.promise;
    };
    return { began: within(began.promise, word), go: () => held.resolve(undefined) };
  };
  const during = hold("amber");
  const first = await jobs.submit({
    documents: [note("gone", "amber gone"), note("again", "amber again"), note("stays")],
  });
  await during.began;
  await index.remove("gone");
  await index.put(note("again", "A new version."));
  during.go();
  await jobs.wait(first.job);
  assert.deepEqual(await ids(), ["again", "stays"]);
  assert.equal(await vectorsIn(store), 2);
  await index.finishRemoval({ now: true });

  // Its vector is in the cache when it is saved again, and the rest of the step is not made yet.
  const after = hold("harbour");
  const later = await jobs.submit({
    documents: [note("again", "cobalt again"), note("long", long(100))],
  });
  await after.began;
  // Those of the two notes above, and this one's.
  await until(async () => (await vectorsIn(store)) >= 3);
  await index.put(note("again", "A newer version."));
  after.go();
  await jobs.wait(later.job);
  assert.deepEqual(await ids(), ["again", "long", "stays"]);
  // It goes with the next removal, whatever that is of.
  await index.remove("stays");
  await index.finishRemoval({ now: true });
  // One for each passage that the index holds.
  assert.deepEqual(await ids(), ["again", "long"]);
  assert.equal(await vectorsIn(store), 101);
});

test("files, pictures and long documents are sent to a hosted model each on their own, as before", {
  timeout,
}, async (t) => {
  const { model, index, jobs, ids, asked } = await setup(t, { bodyLimit: 40_000 });
  const file = Buffer.from("# Pier\n\nThe text of a file.").toString("base64");
  const { job } = await jobs.submit({
    documents: [
      note("before", "Quillon one."),
      { id: "file", bytes: file, mediaType: "text/markdown" },
      note("after", "Quillon two."),
    ],
  });
  assert.equal((await jobs.wait(job)).committed, 3);
  const pages = (await jobs.sync({ documents: [book(25), book(3, "leaflet")] })) as Queued;
  assert.equal((await jobs.wait(pages.job)).committed, 2);
  for (const texts of asked()) {
    const kinds = ["text of a file", "of the book", "Quillon", "of the leaflet"];
    const held = kinds.filter((kind) => texts.some((text) => text.includes(kind)));
    assert.equal(held.length, 1, `${held}`);
  }
  // A span of ten pages is a request, and so is the rest.
  const spans = asked().filter((texts) => texts.some((text) => text.includes("of the book")));
  assert.ok(Math.max(...spans.map((texts) => texts.length)) <= 26);

  // The notes of one step hold no more than one document may.
  const many = Array.from({ length: 12 }, (_, i) => note(`m${i}`, `${i} ${long(9)}`));
  model.requests.length = 0;
  const { job: large } = await jobs.submit({ documents: many });
  assert.equal((await jobs.wait(large)).committed, 12);
  for (const texts of asked()) assert.ok(texts.join("").length <= 40_000, `${texts.length} texts`);
  assert.equal((await ids()).length, 17);
  assert.equal((await index.status()).documents, 17);
});
