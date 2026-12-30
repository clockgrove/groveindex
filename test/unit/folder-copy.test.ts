import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FolderCopy } from "../../src/folder-copy.ts";
import { lock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { confirmationClock } from "../helpers/confirmation-clock.ts";
import { until } from "../helpers/until.ts";
import { copiedFolder } from "../helpers/copied-folder.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

/** How long a save waits for a bucket that does not answer, after it waited `turnMs` for its turn. */
async function waitAfter(t: TestContext, turnMs: number): Promise<number> {
  const dir = await tempDir("folder-copy");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  const silence = Promise.withResolvers<void>();
  t.after(async () => {
    // The close waits for the last publish.
    silence.reject(new Error("the test is over"));
    await index.close();
  });
  await index.put({ id: "a", markdown: "a lantern" });
  const store = index.lanceStore!;
  const Copy = FolderCopy as unknown as new (...args: unknown[]) => FolderCopy;
  const copy = new Copy(dir, await store.ledger(), {
    uri: "s3://b/index",
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
    savedInCopy: true,
  });
  const none = async () => {};
  const silent = { publish: () => silence.promise, close: none };
  Object.assign(copy, { opened: Promise.resolve(silent), first: false });
  store.copy = copy;

  const pending = confirmationClock(copy);
  const turn = await lock(dir, "step");
  t.after(() => turn.release());
  const now = performance.now.bind(performance);
  const saved = assert.rejects(index.put({ id: "b", markdown: "a lantern" }), {
    code: "unavailable",
  });
  t.mock.method(performance, "now", () => now() + turnMs);
  turn.release();
  await until(async () => pending.size > 0);
  const [timer, delay] = [...pending][0]!;
  timer.abort();
  await saved;
  return delay;
}

test("what a save waited for its turn counts toward its wait for a bucket that does not answer", async (t) => {
  const waited = await waitAfter(t, 43_000);
  assert.ok(waited > 4_000, "it still waits some seconds for the bucket");
  assert.ok(waited < 15_000, "it is answered within a minute of its call");
});

test("a save that waited 55 seconds for its turn is answered before a caller that waits a minute gives up", async (t) => {
  // The least time a save waits for the bucket, 5 seconds, would end after the minute.
  assert.ok((await waitAfter(t, 55_000)) < 4_500);
});

test("a save is confirmed once the copy has it, and does not wait for the deletes after it", async (t) => {
  const { dir, ledger } = await copiedFolder(t);
  const Copy = FolderCopy as unknown as new (...args: unknown[]) => FolderCopy;
  const copy = new Copy(dir, ledger, {
    uri: "s3://b/index",
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
    savedInCopy: true,
  });
  const listing = Promise.withResolvers<boolean>();
  t.after(() => {
    // The close waits for the deletes.
    listing.resolve(true);
    return copy.close();
  });
  const none = async () => {};
  const opened = { publish: none, deleted: none, close: none, tidy: () => listing.promise };
  Object.assign(copy, { opened: Promise.resolve(opened), first: false });
  ledger.mark("taken", "a takeover");
  await copy.confirmed({ until: performance.now() + 5_000 });
  assert.equal(ledger.marks().taken, "a takeover");
  assert.equal(copy.status().publishing, true);
  // What says that a removal is complete still waits for them.
  let answered = false;
  const reached = copy.reach(true).finally(() => {
    answered = true;
  });
  await sleep(100);
  assert.equal(answered, false);
  assert.equal(ledger.marks().taken, "a takeover");
  listing.resolve(true);
  assert.equal(await reached, true);
  assert.equal(ledger.marks().taken, undefined);
  await sleep(0);
  assert.equal(copy.status().publishing, false);
});

test("the copy has not let go of removed files when its tidy could not tell which they are", async (t) => {
  const { dir, ledger } = await copiedFolder(t);
  const Copy = FolderCopy as unknown as new (...args: unknown[]) => FolderCopy;
  const copy = new Copy(dir, ledger, {
    uri: "s3://b/index",
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
  });
  t.after(() => copy.close());
  let tidied = false;
  const none = async () => {};
  const opened = { publish: none, deleted: none, close: none, tidy: async () => tidied };
  Object.assign(copy, { opened: Promise.resolve(opened), first: false });
  assert.equal(await copy.reach(true), false);
  assert.equal(await copy.reach(), true);
  tidied = true;
  assert.equal(await copy.reach(true), true);
});
