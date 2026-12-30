import assert from "node:assert/strict";
import { it } from "node:test";
import type { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";
import { until } from "../helpers/until.ts";

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/** What the test reaches of a folder's saves. */
interface Saves {
  waited: Set<number>;
  kept: Map<number, unknown>;
  took: Map<number, unknown>;
  commit(ledger: unknown, rows: { id: string }[], made: unknown): Promise<void>;
}

it("saves made at once share a commit, each caller gets its own answer, and a commit that fails fails only its caller", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("shared-commit");
  const index = await LocalIndex.open({ dir, fields: {}, embedder: new CountingEmbedder() });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const { store } = index as unknown as { store: LanceStore };
  const saves = (await index.jobs()) as unknown as Saves;
  await index.put(note("first"));

  const commits: string[][] = [];
  const commit = saves.commit;
  let fails: (ids: string[]) => boolean = () => false;
  saves.commit = async function (this: Saves, ledger, rows, made) {
    if (rows.length) commits.push(rows.map(({ id }) => id).sort());
    if (fails(rows.map(({ id }) => id))) throw new Error("The commit failed.");
    return commit.call(this, ledger, rows, made);
  };
  const hold = store.hold;
  t.after(() => {
    store.hold = hold;
  });
  /** These saves, made at once, and all of them made before the first commit asks for the lock. */
  const together = async (ids: string[]) => {
    commits.length = 0;
    const lock = await store.hold();
    const answers = ids.map((id) => index.put(note(id)));
    await until(async () => saves.waited.size === ids.length);
    store.hold = async (...args) => {
      await until(async () => saves.kept.size === ids.length || saves.waited.size < ids.length);
      return hold.apply(store, args);
    };
    await lock.release();
    const settled = await Promise.allSettled(answers);
    store.hold = hold;
    return settled.map((answer) =>
      answer.status === "fulfilled"
        ? [answer.value.writtenIds, answer.value.embeddedTexts]
        : (answer.reason as Error).message,
    );
  };
  const found = async () =>
    (await index.find({ words: "lantern", limit: 50 })).hits.map(({ id }) => id).sort();

  // One commit carries the three, and each caller is told of its own document.
  assert.deepEqual(await together(["a", "b", "c"]), [
    [["a"], 1],
    [["b"], 1],
    [["c"], 1],
  ]);
  assert.deepEqual(commits, [["a", "b", "c"]]);

  // The commit of a group fails before it writes: each caller then commits its own.
  let failed = 0;
  fails = (ids) => ids.length > 1 && failed++ === 0;
  assert.deepEqual(await together(["d", "e", "f"]), [
    [["d"], 1],
    [["e"], 1],
    [["f"], 1],
  ]);
  assert.equal(commits[0]!.length, 3);

  // It fails after it wrote: every caller is still told that its document is written.
  const stamped = store.stamped;
  store.stamped = async (...args) => {
    await stamped.apply(store, args);
    store.stamped = stamped;
    throw new Error("The commit failed after its write.");
  };
  fails = () => false;
  assert.deepEqual(await together(["g", "h", "i"]), [
    [["g"], 1],
    [["h"], 1],
    [["i"], 1],
  ]);

  // One document fails every commit it is in: only its caller fails, and nothing of it stays.
  fails = (ids) => ids.includes("bad");
  assert.deepEqual(await together(["bad", "j", "k"]), [
    "The commit failed.",
    [["j"], 1],
    [["k"], 1],
  ]);
  assert.deepEqual([saves.kept.size, saves.took.size, saves.waited.size], [0, 0, 0]);
  assert.deepEqual(await found(), [..."abcdefghijk"].concat("first").sort());
});

it("a close while callers share a commit answers each of them: written, or not made and not there later", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("shared-commit");
  cleanupLast(t, dir);
  const open = () => LocalIndex.open({ dir, fields: {}, embedder: new CountingEmbedder() });
  const index = await open();
  const { store } = index as unknown as { store: LanceStore };
  const saves = (await index.jobs()) as unknown as Saves;
  await index.put(note("first"));

  // Two saves are made, and the commit that carries both is held in its write.
  const lock = await store.hold();
  const made = ["a", "b"].map((id) => index.put(note(id)));
  await until(async () => saves.waited.size === 2);
  const hold = store.hold;
  store.hold = async (...args) => {
    await until(async () => saves.kept.size === 2);
    store.hold = hold;
    return hold.apply(store, args);
  };
  const writing = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const stamped = store.stamped;
  store.stamped = async <T>(seqs: Map<string, number>, work: () => Promise<T>) => {
    store.stamped = stamped;
    writing.resolve();
    await go.promise;
    return stamped.call(store, seqs, work) as Promise<T>;
  };
  await lock.release();
  await writing.promise;
  // A third one comes while that commit runs, and then the index is closed.
  const late = index.put(note("late"));
  await until(async () => saves.waited.size === 3);
  const closed = index.close();
  go.resolve();
  assert.deepEqual(
    (await Promise.all(made)).map(({ writtenIds }) => writtenIds),
    [["a"], ["b"]],
  );
  await assert.rejects(late, { code: "unavailable" });
  await closed;

  const again = await open();
  t.after(() => again.close());
  await again.put(note("after"));
  const held = (await again.list({ limit: 50 })).documents.map(({ id }) => id).sort();
  assert.deepEqual(held, ["a", "after", "b", "first"]);
});
