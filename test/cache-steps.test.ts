import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { SyncDocument } from "../src/contract/sync.ts";
import type { Queued } from "../src/contract/jobs.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { sha256Hex } from "../src/source.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

/** An index whose clock goes on by `ms` with each call of its embedder, and what its jobs' steps do. */
async function setup(t: TestContext, ms: number) {
  const dir = await tempDir("cache-steps");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  const jobs = await index.jobs();
  let clock = 0;
  /** The work that a kill at this moment would lose, and the most it ever was. */
  let unsaved = 0;
  let most = 0;
  let texts = 0;
  /** Each step's writes that change the vector cache. */
  const steps: number[] = [];
  const saves = jobs as unknown as { now(): number; step(o?: object): Promise<unknown> };
  saves.now = () => clock;
  const step = saves.step.bind(saves);
  saves.step = async (o) => {
    steps.push(0);
    return step(o);
  };
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (all) => {
    clock += ms;
    unsaved += ms;
    most = Math.max(most, unsaved);
    texts += all.length;
    return embedTexts(all);
  };
  const cache = (await store["table"]("vectors", "write"))!;
  const add = cache.add.bind(cache);
  cache.add = async (...args) => {
    steps[steps.length - 1]!++;
    const done = await add(...args);
    unsaved = 0;
    return done;
  };
  return { index, jobs, cache, seen: () => ({ steps: steps.filter(Boolean), most, texts }) };
}

test("a step writes the vectors of its documents at most twice, and never leaves much of them unwritten", async (t) => {
  const { jobs, cache, seen } = await setup(t, 300);
  const documents = Array.from({ length: 40 }, (_, i) => ({
    id: `n${i}`,
    markdown: `note ${i} about a lantern`,
  }));
  const { job } = await jobs.submit({ documents });
  assert.equal((await jobs.wait(job)).committed, 40);
  const { steps, most, texts } = seen();
  assert.equal(texts, 40);
  assert.equal(await cache.countRows(), 40);
  // Seven documents pass two seconds: two groups of them in each step, and what is left in the last.
  assert.deepEqual(steps, [2, 2, 2]);
  assert.equal(most, 2_100);
});

test("a long document goes on in the next step, and embeds nothing twice", async (t) => {
  const { index, jobs, seen } = await setup(t, 1_500);
  const views = Array.from({ length: 95 }, (_, i) => {
    const text = `page ${i + 1} of a lantern`;
    const anchor = { page: i + 1 };
    return { view: `p${i + 1}`, kind: "text" as const, anchor, sha256: sha256Hex(text), text };
  });
  const book: SyncDocument = {
    id: "book",
    uri: "doc://book",
    version: "1",
    fields: {},
    content: { sha256: sha256Hex("book"), views },
  };
  const { job } = (await jobs.sync({ documents: [book] })) as Queued;
  assert.equal((await jobs.wait(job)).committed, 1);
  const { steps, most, texts } = seen();
  // Each page once, and the document's own text.
  assert.equal(texts, 96);
  assert.ok(steps.length > 1 && Math.max(...steps) <= 2, `${steps}`);
  assert.equal(most, 3_000);
  assert.equal((await index.find({ words: "page", limit: 5 })).hits.length, 1);
});
