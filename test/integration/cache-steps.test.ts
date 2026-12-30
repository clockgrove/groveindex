import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MergeInsertBuilder } from "@lancedb/lancedb";
import type { SyncDocument } from "../../src/contract/sync.ts";
import type { Queued } from "../../src/contract/jobs.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { book } from "../helpers/book.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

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
  const written = async <T>(write: Promise<T>) => {
    steps[steps.length - 1]!++;
    const done = await write;
    unsaved = 0;
    return done;
  };
  const add = cache.add.bind(cache);
  cache.add = (...args) => written(add(...args));
  // A vector that replaces another one is merged.
  const { execute } = MergeInsertBuilder.prototype;
  t.mock.method(
    MergeInsertBuilder.prototype,
    "execute",
    function (this: MergeInsertBuilder, ...args: Parameters<typeof execute>) {
      const { schema } = args[0] as unknown as { schema: { fields: { name: string }[] } };
      const merged = () => execute.apply(this, args);
      return schema.fields.some(({ name }) => name === "embedder") ? written(merged()) : merged();
    },
  );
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
  // A seventh document would pass two seconds: two groups of six in each step, and the last four.
  assert.deepEqual(steps, [2, 2, 2, 1]);
  assert.equal(most, 1_800);
});

test("a step that replaces a vector beside new ones writes the cache at most twice", async (t) => {
  const { index, jobs, cache, seen } = await setup(t, 600);
  const bytes = Buffer.from("a picture of a lantern");
  const picture = (id: string, shift: number): SyncDocument => {
    const vec: number[] = Array.from({ length: 768 }, (_, i) => (i ? 0 : 1));
    vec[1] = shift;
    const sha256 = sha256Hex(bytes);
    return {
      id,
      uri: `doc://${id}`,
      version: "1",
      fields: {},
      content: {
        sha256: sha256Hex(id),
        views: [{ view: "v", kind: "image", sha256, vectors: { scripted: vec } }],
      },
    };
  };
  const vectorsBy = [{ id: "scripted", revision: "1" }];
  const first = (await jobs.sync({ documents: [picture("a", 0)], vectorsBy })) as Queued;
  assert.equal((await jobs.wait(first.job)).committed, 1);
  const rows = await cache.countRows();
  const before = seen().steps.length;
  const texts = Array.from({ length: 10 }, (_, i) => book(1, `n${i}`));
  const documents = [picture("a", 0), picture("b", 0.001), ...texts];
  const { job } = (await jobs.sync({ documents, vectorsBy })) as Queued;
  assert.equal((await jobs.wait(job)).committed, 11);
  const steps = seen().steps.slice(before);
  assert.ok(steps.length && Math.max(...steps) <= 2, `${steps}`);
  assert.ok((await cache.countRows()) > rows);
  const replaced = await cache
    .query()
    .where(`sha256 = '${sha256Hex(bytes)}'`)
    .toArray();
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].vec.get(1), Math.fround(0.001));
  assert.equal((await index.list()).documents.length, 12);
});

test("a long document whose program is killed before a write of the cache repeats about two seconds of work", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("cache-steps-killed");
  cleanupLast(t, dir);
  // Each of its four spans takes 1,990 ms by the program's clock.
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../helpers/killed-in-book.ts"), dir],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let said = "";
  child.stdout.on("data", (data) => (said += data));
  await once(child, "close");
  const made = said.trim().split("\n");
  assert.ok(made.length > 1, said);

  const embedder = new ScriptedEmbedder();
  const again: string[] = [];
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (all) => {
    again.push(...all);
    return embedTexts(all);
  };
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  (await index.jobs()).start();
  const ledger = (await store.ledger())!;
  await until(async () => !ledger.waiting().length);
  assert.equal((await index.list()).documents.length, 1);
  // The pages of one span of 1,990 ms, and not of two.
  const repeated = made.filter((text) => text.startsWith("page") && again.includes(text));
  assert.equal(repeated.length, 10, repeated.join());
});

test("a long document goes on in the next step, and embeds nothing twice", async (t) => {
  const { index, jobs, seen } = await setup(t, 1_500);
  const { job } = (await jobs.sync({ documents: [book(95)] })) as Queued;
  assert.equal((await jobs.wait(job)).committed, 1);
  const { steps, most, texts } = seen();
  // Each page once, and the document's own text.
  assert.equal(texts, 96);
  assert.ok(steps.length > 1 && Math.max(...steps) <= 2, `${steps}`);
  assert.equal(most, 1_500);
  assert.equal((await index.find({ words: "page", limit: 5 })).hits.length, 1);
});
