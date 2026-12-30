import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import type { Table } from "@lancedb/lancedb";
import type { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import type { FieldValue } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";
import { until } from "../helpers/until.ts";

const timeout = 120_000;
const fields = { shelf: "string", size: "number" } as const;
const note = (id: string, markdown: string, values: Record<string, FieldValue> = {}) => ({
  id,
  markdown,
  fields: values,
});

/** An embedder that holds the text with `word` in it until it is let go: a document being prepared. */
function gated(t: TestContext) {
  const embedder = new CountingEmbedder();
  const gates = new Map<string, { began: PromiseWithResolvers<void>; go: () => void }>();
  const embedTexts = embedder.embedTexts.bind(embedder);
  // A test that failed leaves nothing held: its folder closes.
  t.after(() => {
    for (const { go } of gates.values()) go();
  });
  embedder.embedTexts = async (texts) => {
    for (const [word, { began, go }] of gates)
      if (texts.some((text) => text.includes(word))) {
        gates.delete(word);
        const held = Promise.withResolvers<void>();
        gates.set(`${word} held`, { began, go: held.resolve });
        began.resolve();
        await held.promise;
        void go;
      }
    return embedTexts(texts);
  };
  /** Holds the next text with this word. `began` resolves once it is held, `go` lets it go. */
  const hold = (word: string) => {
    const began = Promise.withResolvers<void>();
    gates.set(word, { began, go: () => {} });
    return { began: began.promise, go: () => gates.get(`${word} held`)!.go() };
  };
  return { embedder, hold };
}

async function setup(t: TestContext) {
  const dir = await tempDir("prepare-without-lock");
  const indexes: LocalIndex[] = [];
  t.after(async () => {
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  /** One program on the folder. */
  const open = async (embedder = new CountingEmbedder()) => {
    const index = await LocalIndex.open({ dir, fields, embedder });
    indexes.push(index);
    const jobs = await index.jobs();
    const held = async (id: string) => {
      const [hit] = (await index.find({ filter: [{ field: "id", op: "=", value: id }] })).hits;
      return hit && { text: hit.text?.trim(), fields: hit.fields };
    };
    const { store } = index as unknown as { store: LanceStore };
    return { index, jobs, held, store };
  };
  return { open };
}

it("answers saves, patches and removals while a job's document is prepared, also of that job's documents and from a second program", {
  timeout,
}, async (t) => {
  const { embedder, hold } = gated(t);
  const { open } = await setup(t);
  const { index, jobs, held } = await open(embedder);
  const second = await open();
  await index.put([note("kept", "kept words", { shelf: "k" }), note("old", "old words")]);

  const slow = hold("slow");
  const { job } = await jobs.submit({
    documents: [
      note("mine", "the job's words", { shelf: "j" }),
      note("gone", "the job's words", { shelf: "j" }),
      note("a", "slow words", { shelf: "a" }),
    ],
  });
  await slow.began;

  // Other documents, on the same program and from a second one.
  assert.deepEqual((await index.put(note("x", "quick words"))).writtenIds, ["x"]);
  assert.deepEqual((await second.index.put(note("y", "quick words"))).writtenIds, ["y"]);
  assert.equal((await index.patch("kept", { size: 1 })).patched, 1);
  assert.equal((await second.index.remove("old")).removed, 1);
  assert.equal((await held("x"))?.text, "quick words");
  assert.deepEqual((await held("kept"))?.fields, { shelf: "k", size: 1 });
  assert.equal(await held("old"), undefined);

  // The documents the job is preparing: a patch, the caller's own save, and a removal.
  assert.equal((await second.index.patch("a", { size: 7 })).queued, 1);
  assert.deepEqual((await index.put(note("mine", "my own words"))).writtenIds, ["mine"]);
  assert.equal((await index.remove("gone")).queued, 1);
  // A second program's job waits for the first one's, and is done.
  const theirs = await second.jobs.submit({ documents: note("z", "their words") });

  slow.go();
  const status = await jobs.wait(job);
  assert.deepEqual([status.committed, status.superseded], [1, 2]);
  // What was answered holds after the save has landed.
  assert.deepEqual(await held("a"), { text: "slow words", fields: { shelf: "a", size: 7 } });
  assert.equal((await held("mine"))?.text, "my own words");
  assert.equal(await held("gone"), undefined);
  assert.equal((await second.jobs.wait(theirs.job)).committed, 1);
  assert.equal((await held("z"))?.text, "their words");
});

it("a document prepared across a pause, a cancel or a reset is not written before its time, and not embedded twice", {
  timeout,
}, async (t) => {
  const { embedder, hold } = gated(t);
  const { open } = await setup(t);
  const { index, jobs, held, store } = await open(embedder);

  // Paused while it is prepared: nothing is written, and after the resume it is not made again.
  const paused = hold("paused");
  const first = await jobs.submit({ documents: note("p", "paused words") });
  await paused.began;
  await jobs.control(first.job, "pause");
  paused.go();
  assert.equal((await jobs.wait(first.job)).outcome, "paused");
  assert.equal(await held("p"), undefined);
  const embedded = embedder.texts;
  await jobs.control(first.job, "resume");
  assert.equal((await jobs.wait(first.job)).committed, 1);
  assert.equal((await held("p"))?.text, "paused words");
  assert.equal(embedder.texts, embedded);

  // Cancelled while it is prepared: it is never written, and the vectors of the document that
  // was made before the cancel leave the vector cache.
  const cache = (store as unknown as { table(name: string, mode: "read"): Promise<Table> }).table;
  const vectors = async () => (await cache.call(store, "vectors", "read")).countRows();
  const before = await vectors();
  const cancelled = hold("cancelled");
  const second = await jobs.submit({
    documents: [note("made", "made words"), note("c", "cancelled words")],
  });
  await cancelled.began;
  await jobs.control(second.job, "cancel");
  cancelled.go();
  assert.equal((await jobs.wait(second.job)).outcome, "cancelled");
  assert.equal(await held("c"), undefined);
  // Removed while it is embedded: its vector is not kept either.
  const removed = hold("removed");
  const gone = await jobs.submit({ documents: note("e", "removed words") });
  await removed.began;
  assert.equal((await index.remove("e")).queued, 1);
  removed.go();
  await jobs.wait(gone.job);
  await index.finishRemoval({ now: true });
  assert.equal(await vectors(), before);

  // A reset while a job is prepared. The document found unchanged before it is written after it,
  // the one made across it is written without being embedded again, and a save during the reset
  // succeeds.
  await index.put(note("same", "the same words"));
  const across = hold("across");
  const third = await jobs.submit({
    documents: [note("same", "the same words"), note("r", "across words")],
  });
  await across.began;
  const reset = (async () => {
    const lock = await store.hold();
    try {
      await store.reset({ keepVectors: false });
    } finally {
      await lock.release();
    }
  })();
  const during = index.put(note("during", "words during the reset"));
  await reset;
  assert.deepEqual((await during).writtenIds, ["during"]);
  across.go();
  assert.equal((await jobs.wait(third.job)).committed, 2);
  assert.equal((await held("same"))?.text, "the same words");
  assert.equal((await held("r"))?.text, "across words");
  assert.equal((await held("during"))?.text, "words during the reset");
  assert.equal(await held("p"), undefined);
});

it("a patch and a removal that another program's commit makes count what the index held", {
  timeout,
}, async (t) => {
  const { embedder, hold } = gated(t);
  const { open } = await setup(t);
  const first = await open(embedder);
  const second = await open();
  const saves = second.jobs as unknown as { step: (...args: unknown[]) => Promise<unknown> };
  const { step } = saves;
  const waiting = async (kind: string) =>
    (await first.store.ledger())!.waiting().some((row) => row.kind === kind);
  for (const change of ["patch", "remove"] as const) {
    // The second program's own step is held, so the first one's commit makes its change.
    const free = Promise.withResolvers<void>();
    t.after(() => free.resolve());
    saves.step = async (...args) => {
      await free.promise;
      return step.apply(saves, args);
    };
    const slow = hold(`slow ${change}`);
    const text = `slow ${change} words`;
    const { job } = await first.jobs.submit({ documents: note(`new-${change}`, text) });
    await slow.began;
    const answer =
      change === "patch"
        ? second.index.patch(`new-${change}`, { size: 1 })
        : second.index.remove(`new-${change}`);
    await until(() => waiting(change));
    slow.go();
    await first.jobs.wait(job);
    await until(async () => !(await waiting(change)));
    saves.step = step;
    free.resolve();
    // The index held no such document when the change was made: it was only queued.
    const { patched, removed, queued } = (await answer) as unknown as Record<string, number>;
    assert.deepEqual([patched ?? removed, queued], [0, 1]);
  }
});

it("a patch that another program's commit made after this program took it counts the document it changed", {
  timeout,
}, async (t) => {
  const { open } = await setup(t);
  const first = await open();
  const second = await open();
  await first.index.put(note("there", "words that are there"));
  const saves = second.jobs as unknown as { waited: Set<number> };

  // The second program takes the patch with a save, and commits only after the first has made it.
  const { store } = second;
  const lock = store.hold;
  const made = Promise.withResolvers<void>();
  let patch: Promise<unknown> | undefined;
  store.hold = async (...args) => {
    if (patch) await made.promise;
    else {
      patch = second.index.patch("there", { size: 1 });
      await until(async () => saves.waited.size === 2);
    }
    return lock.apply(store, args);
  };
  t.after(() => {
    store.hold = lock;
    made.resolve();
  });
  const put = second.index.put(note("new", "new words"));
  await until(async () => patch !== undefined);
  const ledger = (await first.store.ledger())!;
  const waits = () => ledger.waiting().some((row) => row.kind === "patch");
  await until(async () => waits());
  const { job } = await first.jobs.submit({ documents: note("other", "other words") });
  await first.jobs.wait(job);
  await until(async () => !waits());
  made.resolve();
  await put;
  const { patched, queued } = (await patch) as Record<string, number>;
  assert.deepEqual([patched, queued], [1, 0]);
  assert.equal((await second.held("there"))?.fields.size, 1);
});
