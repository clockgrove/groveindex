import { sha256Hex } from "../../src/source.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Ledger } from "../../src/ledger.ts";
import { LocalIndex, type LocalIndexOptions } from "../../src/local.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { within } from "../helpers/until.ts";
import { spokenWav } from "../helpers/wav.ts";

const notes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: "n" + i, markdown: "lantern " + i }));

async function folder(t: TestContext, options: Partial<LocalIndexOptions> = {}) {
  const dir = await tempDir("submitted-groups");
  cleanupLast(t, dir);
  const model = new ScriptedEmbedder();
  const index = await LocalIndex.open({ dir, fields: {}, embedder: model, ...options });
  t.after(() => index.close());
  const queue = await index.queue();
  queue["now"] = () => 0;
  const store = index.lanceStore!;
  const ledger = await store.ledger(true);
  const groups: number[] = [];
  const merge = store.mergeVectors.bind(store);
  store.mergeVectors = async (rows, seqs) => {
    await merge(rows, seqs);
    groups.push(new Set(seqs.values()).size);
  };
  const embed = model.embedTexts.bind(model);
  return { index, dir, model, queue, ledger, groups, embed, store };
}

test("grouped vector commits during continuous submission", async (t) => {
  const { index, queue, model, groups, embed, ledger } = await folder(t);
  const arrivals: string[] = [];
  let calls = 0;
  model.embedTexts = async (texts) => {
    if (++calls <= 8) {
      const ready = Promise.withResolvers<void>();
      const words = ledger.wordsOnly.bind(ledger);
      ledger.wordsOnly = (...args) => {
        const files = words(...args);
        if (ledger.owed(1, { collection: "default", skip: [] })[0]?.id === "a" + calls)
          ready.resolve();
        return files;
      };
      arrivals.push(
        (await index.submit({ documents: { id: "a" + calls, markdown: "arrival " + calls } })).job,
      );
      await within(ready.promise, "arrival");
      ledger.wordsOnly = words;
    }
    return embed(texts);
  };
  const { job } = await index.submit({ documents: notes(64) });
  assert.equal((await queue.wait(job)).committed, 64);
  for (const id of arrivals) assert.equal((await queue.wait(id)).committed, 1);
  t.diagnostic(JSON.stringify(groups));
  assert.equal(calls, 72);
  assert.deepEqual(groups, [64, 8]);
});

function wordsPublished(ledger: Ledger, count: number) {
  const ready = Promise.withResolvers<void>();
  const words = ledger.wordsOnly.bind(ledger);
  ledger.wordsOnly = (...args) => {
    const files = words(...args);
    if (ledger.pendingVectors("default") === count) ready.resolve();
    return files;
  };
  return ready.promise;
}

test("transcription allows vector commits and another group", async (t) => {
  const transcriber = new ScriptedTranscriber();
  const { index, queue, model, groups, embed, ledger } = await folder(t, { transcriber });
  const heard = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const transcribe = transcriber.transcribe.bind(transcriber);
  transcriber.transcribe = async (audio) => {
    heard.resolve();
    await resume.promise;
    return transcribe(audio);
  };
  const began = Promise.withResolvers<void>(),
    next = Promise.withResolvers<void>();
  let calls = 0;
  model.embedTexts = async (texts) => {
    if (++calls === 1) {
      began.resolve();
      await heard.promise;
    }
    if (calls === 65) next.resolve();
    return embed(texts);
  };
  const ready = wordsPublished(ledger, 128);
  const { job } = await index.submit({ documents: notes(128) });
  try {
    await within(began.promise, "embedding");
    const talk = await index.submit({
      documents: [1, 2].map((i) => ({
        id: "talk" + i,
        bytes: Buffer.from(spokenWav("copper " + i)).toString("base64"),
        mediaType: "audio/wav",
      })),
    });
    await within(ready, "backlog");
    await within(next.promise, "next vector group");
    assert.deepEqual(groups, [64]);
    resume.resolve();
    assert.equal((await queue.wait(talk.job)).committed, 2);
    assert.equal((await queue.wait(job)).committed, 128);
  } finally {
    heard.resolve();
    resume.resolve();
  }
});

test("bounded reconstruction and an oversized document alone", async (t) => {
  const { index, queue, store, model, embed, ledger } = await folder(t, { bodyLimit: 13000 });
  const reads: string[][] = [];
  const read = store.rowsOf.bind(store);
  store.rowsOf = async (...args) => {
    reads.push([...args[1]]);
    return read(...args);
  };
  const ready = wordsPublished(ledger, 7);
  const calls: string[] = [];
  model.embedTexts = async (texts) => {
    if (!calls.length) await within(ready, "all seven documents awaiting vectors");
    calls.push(...texts);
    return embed(texts);
  };
  const { job } = await index.submit({
    documents: [...notes(6), { id: "large", markdown: "oak ".repeat(1500) }],
  });
  assert.equal((await queue.wait(job)).committed, 7);
  assert.ok(calls.length >= 7);
  assert.ok(reads.some((ids) => ids.length === 2));
  assert.ok(reads.some((ids) => ids.length === 1 && ids[0] === "large"));
  assert.ok(
    reads.every((ids) => ids.length <= 2 && (!ids.includes("large") || ids.length === 1)),
    JSON.stringify(reads),
  );
});

test("restart reuses completed local batches of a killed submission", async (t) => {
  const dir = await tempDir("submitted-restart");
  cleanupLast(t, dir);
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../helpers/killed-submission.ts"), dir],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  await once(child, "close");
  const [job, ...batches] = output.trim().split("\n");
  assert.ok(job && batches.length > 0, output.slice(0, 100));
  const before = batches.flatMap((line) => JSON.parse(line) as string[]);
  const model = new ScriptedEmbedder();
  const after: string[] = [];
  const embed = model.embedTexts.bind(model);
  model.embedTexts = async (texts) => {
    after.push(...texts.map((t) => sha256Hex(t)));
    return embed(texts);
  };
  const index = await LocalIndex.open({ dir, fields: {}, embedder: model });
  t.after(() => index.close());
  const queue = await index.queue();
  queue.start();
  assert.equal((await queue.wait(job)).committed, 1);
  assert.ok(after.length > 0);
  assert.equal(new Set([...before, ...after]).size, before.length + after.length);
  t.diagnostic(JSON.stringify([before.length, after.length]));
  assert.equal(before.length, 48);
  assert.equal(after.length, 49);
});

test("collections publish words independently in one folder", async (t) => {
  const { dir, index, model, embed, queue } = await folder(t);
  const second = await LocalIndex.open({
    dir,
    collection: "second",
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => second.close());
  const began = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  model.embedTexts = async (texts) => {
    began.resolve();
    await release.promise;
    return embed(texts);
  };
  const first = await index.submit({ documents: notes(1) });
  try {
    await within(began.promise, "first collection");
    const { job } = await second.submit({ documents: notes(1) });
    await within((await second.queue()).wait(job), "second collection");
    assert.equal((await second.find({ words: "lantern", mode: "keyword" })).hits[0]?.id, "n0");
  } finally {
    release.resolve();
  }
  assert.equal((await queue.wait(first.job)).committed, 1);
});
