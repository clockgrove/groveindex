import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Table } from "@lancedb/lancedb";
import type { Queued } from "../../src/contract/jobs.ts";
import { CANARY_TEXT } from "../../src/canary.ts";
import type { LanceStore } from "../../src/lance-store.ts";
import type { Ledger } from "../../src/ledger.ts";
import { LocalIndex, type LocalIndexOptions } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { CachedVector } from "../../src/store.ts";
import { book } from "../helpers/book.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until, within } from "../helpers/until.ts";
import { LIMITED, REFUSED, workersAi, workersAiEmbedder } from "../helpers/workers-ai.ts";

const timeout = 120_000;
const note = (id: string, text = `The lantern of ${id} is lit.`) => ({ id, markdown: text });
const notes = (count: number) => Array.from({ length: count }, (_, i) => note(`n${i}`));
/** What sends this Markdown as a file. */
const fileOf = (text: string) => ({
  bytes: Buffer.from(text).toString("base64"),
  mediaType: "text/markdown",
});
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

/** The writes of the cache beside the commits', by the hosted vectors in each. */
const writesOf = (store: LanceStore) => {
  const writes: number[] = [];
  const together = store.cacheTogether.bind(store);
  store.cacheTogether = async (vectors: Map<string, CachedVector[]>) => {
    const paid = [...vectors].filter(([key]) => key.includes("cloudflare/"));
    writes.push(paid.reduce((sum, [, some]) => sum + some.length, 0));
    return together(vectors);
  };
  return writes;
};

/** A second model, which the first one's space is beside. */
const other = (url: string) => workersAiEmbedder(url, "bge-base-en-v1.5");

test("a step sends its short documents to each hosted space in one request, and writes the cache once for it", {
  timeout,
}, async (t) => {
  const local = new ScriptedEmbedder();
  const hosted = await workersAi(t);
  // Beside a local space that takes the texts too.
  const { jobs, store, ledger, index, ids } = await setup(t, {
    embedder: local,
    spaces: [workersAiEmbedder(hosted.url)],
  });
  (jobs as unknown as { now(): number }).now = () => 0;
  const writes = writesOf(store);
  const { job } = await jobs.submit({ documents: notes(64) });
  const done = await jobs.wait(job);
  assert.equal(done.committed, 64);
  // What the service received: the 64 notes, and the index's one test sentence.
  assert.deepEqual(
    hosted.requests.map((texts) => texts.length),
    [64, 1],
  );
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
  assert.deepEqual(await ids(), documents.map(({ id }) => id).sort());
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
    ledger.owed(3, { collection: ledger.job(job)!.collection, skip: [] }).map(({ tries }) => tries),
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
  const helper = join(import.meta.dirname, "../helpers/hosted-job.ts");
  const child = spawn(process.execPath, [helper, dir, model.url], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  child.stdin.end(text);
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
  const { job } = await jobs.submit({
    documents: [
      note("before", "Quillon one."),
      { id: "file", ...fileOf("# Pier\n\nThe text of a file.") },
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

test("documents whose request lost its connection stay together, and one that always loses it fails alone", {
  timeout,
}, async (t) => {
  const { model, jobs, asked, ids } = await setup(t);
  model.answer = async (texts) =>
    asked().length === 1 || texts.some((text) => text.includes("poison")) ? "drop" : undefined;
  const { job } = await jobs.submit({ documents: notes(5) });
  assert.equal((await jobs.wait(job)).committed, 5);
  assert.deepEqual(
    asked().map((texts) => texts.length),
    [5, 5],
  );

  const documents = [...notes(5), note("poison", "A poison lantern.")].map(({ id, markdown }) =>
    note(`b-${id}`, `Again: ${markdown}`),
  );
  model.requests.length = 0;
  // The first request of this job is lost for the poison.
  const later = await jobs.submit({ documents });
  const done = await jobs.wait(later.job);
  assert.deepEqual([done.committed, done.failed], [5, 1]);
  assert.deepEqual(
    done.errors.map(({ id }) => id),
    ["b-poison"],
  );
  assert.equal((await ids()).length, 11);
  // All together on each of three tries. Only the last one, failed, is sent again in halves.
  assert.deepEqual(
    asked().map((texts) => texts.length),
    [6, 6, 6, 3, 2, 1, 1, 1, 3],
  );
});

test("what a file and the test sentences were answered is not paid for again when a later request fails", {
  timeout,
}, async (t) => {
  const second = await workersAi(t);
  const { model, jobs, asked } = await setup(t, { spaces: [other(second.url)] });
  const canaries = (requests: string[][]) =>
    requests.filter(([text]) => text === CANARY_TEXT).length;
  // The first test sentence of the second space is lost, once everything else is answered.
  second.answer = async ([text]) =>
    text === CANARY_TEXT && canaries(second.requests) === 1 ? "drop" : undefined;
  // The second of the file's two requests to the first space is lost once.
  let lost = 0;
  model.answer = async (texts) =>
    texts[0] !== CANARY_TEXT && texts.length < 100 && ++lost === 1 ? "drop" : undefined;
  const { job } = await jobs.submit({
    documents: [{ id: "file", ...fileOf(long(150)) }],
  });
  assert.equal((await jobs.wait(job)).committed, 1);
  const [first, rest, again] = asked();
  assert.equal(asked().length, 3);
  assert.equal(first!.length, 100);
  assert.deepEqual(again, rest);
  assert.equal(canaries(model.requests), 1);
  assert.equal(canaries(second.requests), 2);
  // The file's two requests to the second space.
  assert.equal(second.requests.length, 4);
});

test("the answers of two hosted spaces are each a write of their own, however long the lock takes", {
  timeout,
}, async (t) => {
  const second = await workersAi(t);
  const { jobs, store } = await setup(t, { spaces: [other(second.url)] });
  const writes = writesOf(store);
  const hold = store.hold.bind(store);
  store.hold = async (...args: Parameters<typeof hold>) => {
    await sleep(300);
    return hold(...args);
  };
  const { job } = await jobs.submit({ documents: notes(5) });
  assert.equal((await jobs.wait(job)).committed, 5);
  // The notes in each space, and the test sentence of each.
  assert.deepEqual(writes, [5, 5, 1, 1]);
});

test("a removal of an indexed document leaves no vector of the save that waited to replace it", {
  timeout,
}, async (t) => {
  const { model, index, jobs, store, ids } = await setup(t);
  const { job } = await jobs.submit({ documents: [note("gone")] });
  await jobs.wait(job);
  const began = Promise.withResolvers<void>();
  const held = Promise.withResolvers<undefined>();
  model.answer = async (texts) => {
    if (!texts.some((text) => text.includes("harbour"))) return undefined;
    began.resolve();
    return held.promise;
  };
  const later = await jobs.submit({
    documents: [note("gone", "cobalt instead"), { id: "long", ...fileOf(long(100)) }],
  });
  await within(began.promise, "the long one's request");
  // The first version, and the one that waits.
  assert.equal(await vectorsIn(store), 2);
  await index.remove("gone");
  held.resolve(undefined);
  await jobs.wait(later.job);
  await index.finishRemoval({ now: true });
  assert.deepEqual(await ids(), ["long"]);
  assert.equal(await vectorsIn(store), 100);
});

test("short texts share a hosted request across a words batch split by a long document", {
  timeout,
}, async (t) => {
  const { jobs, asked } = await setup(t, { bodyLimit: 200_000 });
  const { job } = await jobs.submit({
    documents: [note("one", "Quillon one."), note("long", long(90)), note("two", "Quillon two.")],
  });
  assert.equal((await jobs.wait(job)).committed, 3);
  const short = asked().filter((texts) => texts.some((text) => text.includes("Quillon")));
  assert.deepEqual(
    short.map((texts) => texts.map((text) => text.trim())),
    [["two\nQuillon two.", "one\nQuillon one."]],
  );
});

test("looking past long documents keeps no more of the queue than one document may take", {
  timeout,
}, async (t) => {
  const bodyLimit = 200_000;
  const { model, jobs, asked } = await setup(t, { bodyLimit });
  const began = Promise.withResolvers<void>();
  const held = Promise.withResolvers<undefined>();
  model.answer = async (texts) => {
    if (!texts.some((text) => text.includes("first"))) return undefined;
    began.resolve();
    return held.promise;
  };
  const large = long(90);
  const jobsOf = [await jobs.submit({ documents: [note("first", "The first.")] })];
  await within(began.promise, "the first request");

  /** The most of the queue's files that a step held after it read one. */
  let most = 0;
  type Files = Map<string, unknown>;
  const saves = jobs as unknown as {
    load(row: unknown, cache: Files | { files: Files }): Promise<unknown>;
  };
  const load = saves.load.bind(jobs);
  saves.load = async (row, cache) => {
    const file = await load(row, cache);
    const files = cache instanceof Map ? cache : cache.files;
    most = Math.max(most, JSON.stringify([...files.values()]).length);
    return file;
  };
  // Each in a queue file of its own.
  for (const [i, text] of ["Quillon one.", large, "Quillon two.", large, large, large].entries())
    jobsOf.push(await jobs.submit({ documents: [note(`q${i}`, `${text} ${i}`)] }));
  held.resolve(undefined);
  for (const { job } of jobsOf) assert.equal((await jobs.wait(job)).committed, 1);
  assert.ok(most > large.length && most <= bodyLimit * 1.1, `${most} characters`);
  for (const texts of asked()) {
    const parts = texts.filter((text) => text.includes("harbour")).length;
    assert.ok(
      parts === 0 || parts === texts.length,
      `${parts} of ${texts.length} are a long one's`,
    );
  }
  assert.ok(asked().some((texts) => texts.filter((text) => text.includes("Quillon")).length === 2));
});

test("a long document that is first in its step is sent without the short ones after it", {
  timeout,
}, async (t) => {
  const { jobs, asked } = await setup(t);
  const large = long(90);
  assert.ok(large.length > 64 * 1024);
  const { job } = await jobs.submit({ documents: [note("long", large), note("after")] });
  assert.equal((await jobs.wait(job)).committed, 2);
  assert.deepEqual(
    asked().map((texts) => texts.length),
    [90, 1],
  );
});
