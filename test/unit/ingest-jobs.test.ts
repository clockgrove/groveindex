import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Queued } from "../../src/contract/jobs.ts";
import { openIndex, waitForJob } from "../../src/index.ts";
import type { SyncDocument } from "../../src/contract/sync.ts";
import { LocalIndex, type LocalIndexOptions } from "../../src/local.ts";
import { sha256Hex } from "../../src/source.ts";
import { pausedJob } from "../helpers/jobs.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { hostedSpace, scriptedRoute } from "../helpers/hosted.ts";
import { CountingEmbedder } from "../helpers/source.ts";
import { until, within } from "../helpers/until.ts";

const fields = { shelf: "string" } as const;
const note = (id: string, markdown: string) => ({ id, markdown, fields: { shelf: "a" } });

async function setup(t: TestContext) {
  const dir = await tempDir("jobs");
  const embedder = new CountingEmbedder();
  const indexes: LocalIndex[] = [];
  cleanupLast(t, dir);
  t.after(async () => {
    for (const index of indexes) await index.close();
  });
  const open = async (o: Partial<LocalIndexOptions> = {}) => {
    const index = await LocalIndex.open({ dir, embedder, fields, ...o });
    indexes.push(index);
    return index;
  };
  return { dir, embedder, open };
}

const textOf = async (index: LocalIndex, id: string) =>
  (await index.find({ filter: [{ field: "id", op: "=", value: id }] })).hits[0]?.text;

const listed = (id: string, text: string): SyncDocument => ({
  id,
  uri: `doc://${id}`,
  version: sha256Hex(text),
  fields: {},
  content: {
    sha256: sha256Hex(text),
    views: [{ view: "body", kind: "text", sha256: sha256Hex(text), text }],
  },
});
const bare = ({ content: _content, ...doc }: SyncDocument): SyncDocument => doc;

it("indexes a job's documents, isolates a poison one and makes a resend a no-op", async (t) => {
  const { embedder, open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const documents = [note("one", "red lantern"), note("two", "green door")];
  const { job, total } = await jobs.submit({ documents });
  assert.equal(total, 2);
  const done = await jobs.wait(job);
  assert.equal(done.outcome, "committed");
  assert.equal(done.committed, 2);
  assert.deepEqual(done.price, { usd: 0 });
  assert.equal((await index.status()).documents, 2);
  assert.equal((await index.find({ words: "lantern" })).hits[0]?.id, "one");

  embedder.reset();
  assert.equal((await jobs.submit({ documents })).job, job);
  // The same content in a new job reaches the committed version, or the vector cache.
  const again = await jobs.submit({ documents, runId: "again" });
  assert.notEqual(again.job, job);
  assert.equal((await jobs.wait(again.job)).committed, 2);
  assert.equal(embedder.texts, 0);
  assert.equal((await index.status()).documents, 2);

  const mixed = await jobs.submit({
    documents: [note("three", "blue gate"), { ...note("bad", "x"), fields: { shelf: 3 } }],
  });
  const ended = await jobs.wait(mixed.job);
  assert.equal(ended.outcome, "failed");
  assert.deepEqual([ended.committed, ended.failed], [1, 1]);
  assert.equal(ended.errors[0]?.id, "bad");
  assert.equal(ended.errors[0]?.error.code, "invalid_input");
  assert.equal((await index.status()).documents, 3);
});

it("counts a document as committed only once the copy that a save waits for has it", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const store = index.lanceStore!;
  const ledger = await store.ledger(true);
  // A copy that takes nothing by itself. The mark is what a first publish leaves.
  ledger.mark("sending", "m1");
  store.copy = {
    savedInCopy: true,
    lags: () => false,
    status: () => ({}),
    admitSave() {},
    soon() {},
    forgetAhead() {},
    ahead: async () => {},
    confirmed: async () => {},
    reach: async () => true,
    close: async () => {},
  } as unknown as NonNullable<typeof store.copy>;
  const documents = Array.from({ length: 3 }, (_, i) => note(`n-${i}`, `lantern ${i}`));
  const { job } = await jobs.submit({ documents });
  await until(async () => ledger.job(job)?.done === documents.length);
  // The disk has them all, and a lost disk would take them back.
  const before = await jobs.status(job);
  assert.deepEqual([before.outcome, before.committed], ["running", 0]);
  ledger.published(ledger.unpublished().through);
  const after = await jobs.status(job);
  assert.deepEqual([after.outcome, after.committed], ["committed", documents.length]);
});

it("finishes a short collection while another collection's first step is held", async (t) => {
  const { embedder, open } = await setup(t);
  const began = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const embed = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    embedder.embedTexts = embed;
    began.resolve();
    await release.promise;
    return embed(texts);
  };
  const steps: string[] = [];
  const jobsOf = async (collection: string) =>
    (await open({ collection })).jobs({ onStep: () => steps.push(collection) });
  const long = await jobsOf("long");
  const short = await jobsOf("short");
  const many = Array.from({ length: 160 }, (_, i) => note(`n${i}`, `Note ${i}`));
  const first = await long.submit({ documents: many });
  try {
    await within(began.promise, "long collection");
    const second = await short.submit({ documents: note("one", "red lantern") });
    assert.equal((await within(short.wait(second.job), "short collection")).committed, 1);
  } finally {
    release.resolve();
  }
  assert.equal((await long.wait(first.job)).committed, many.length);
  assert.deepEqual(steps, ["short", "long", "long", "long"]);
});

it("ends with the last write of a document, whether a job or a direct call made it", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const first = { job: await pausedJob(jobs, note("doc", "version one")) };
  const second = await jobs.submit({ documents: note("doc", "version two") });
  await jobs.wait((second as Queued).job);
  await jobs.control(first.job, "resume");
  assert.equal((await jobs.wait(first.job)).superseded, 1);
  assert.equal(await textOf(index, "doc"), "version two");

  // Returning to earlier content is a new write, not a resend of the job that first made it.
  const back = await jobs.submit({ documents: note("doc", "version one") });
  assert.notEqual(back.job, first.job);
  await jobs.wait(back.job);
  assert.equal(await textOf(index, "doc"), "version one");

  const held = await jobs.submit({ documents: note("doc", "from a job") });
  await jobs.control(held.job, "pause");
  await index.put(note("doc", "put directly"));
  await jobs.control(held.job, "resume");
  await jobs.wait(held.job);
  assert.equal(await textOf(index, "doc"), "put directly");
  await index.remove("doc");
  await jobs.wait((await jobs.submit({ documents: note("doc", "put directly") })).job);
  assert.equal(await textOf(index, "doc"), "put directly");
});

it("syncs a listing through jobs and records what it was built from when all has settled", async (t) => {
  const { embedder, open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const [a, b, c] = [listed("a", "red lantern"), listed("b", "green door"), listed("c", "blue")];
  assert.deepEqual((await jobs.sync({ documents: [bare(a), bare(b)], head: "h1" })).needed, [
    "a",
    "b",
  ]);
  const first = await jobs.sync({ documents: [a, bare(b)], head: "h1" });
  assert.deepEqual(first.needed, ["b"]);
  const second = await jobs.sync({ documents: [bare(a), b], head: "h1" });
  assert.equal("needed" in second, false);
  assert.equal((await jobs.wait((first as Queued).job)).committed, 1);
  assert.equal((await jobs.wait((second as Queued).job)).committed, 1);
  assert.equal((await index.status()).builtFrom?.head, "h1");

  embedder.reset();
  assert.equal("job" in (await jobs.sync({ documents: [a, b], head: "h2" })), false);
  assert.equal(embedder.texts, 0);
  assert.equal((await index.status()).builtFrom?.head, "h2");

  const third = await jobs.sync({ documents: [bare(a), c], head: "h3" });
  assert.equal((await jobs.wait((third as Queued).job)).committed, 2);
  const { documents } = await index.list();
  assert.deepEqual(
    documents.map((d) => d.id),
    ["a", "c"],
  );
  assert.equal((await index.status()).builtFrom?.head, "h3");
});

it("continues a job another open left, and prices hosted work before any is spent", async (t) => {
  const { open } = await setup(t);
  const route = scriptedRoute();
  const embedder = hostedSpace(route.factory);
  const titled = (id: string, title: string) =>
    note(id, `---\ntitle: ${title}\n---\n\nred lantern`);
  let index = await open({ embedder });
  const started = await index.jobs();
  const { job } = await started.submit({ documents: [titled("one", "Lamps")] });
  await started.control(job, "pause");
  await index.close();
  assert.deepEqual(route.sent, []);

  index = await open({ embedder });
  const jobs = await index.jobs();
  assert.equal((await jobs.status(job)).outcome, "paused");
  await jobs.control(job, "resume");
  const done = await jobs.wait(job);
  assert.equal(done.outcome, "committed");
  assert.ok(typeof done.price === "object" && done.price.usd > 0);
  const spent = route.sent.length;
  const same = await jobs.submit({ documents: [titled("two", "Lamps")] });
  await jobs.wait(same.job);
  assert.equal(route.sent.length, spent, "the same text under the same title is paid for once");
  const other = await jobs.submit({ documents: [titled("three", "Boats")] });
  await jobs.wait(other.job);
  assert.equal(route.sent.length, spent + 1, "a title is part of what is embedded");
});

it("embeds a long source span by span and keeps finished spans across a retry", async (t) => {
  const { embedder, open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const views = Array.from({ length: 25 }, (_, i) => {
    const text = `page ${i + 1}`;
    return {
      view: `p${i + 1}`,
      kind: "text" as const,
      anchor: { page: i + 1 },
      sha256: sha256Hex(text),
      text,
    };
  });
  let calls = 0;
  t.mock.method(embedder, "embedTexts", async (texts: string[]) => {
    if (++calls === 3) throw new Error("connection lost");
    embedder.texts += texts.length;
    return embedder.inner.embedTexts(texts);
  });
  const doc = { ...bare(listed("book", "x")), content: { sha256: sha256Hex("book"), views } };
  const { job } = (await jobs.sync({ documents: [doc] })) as Queued;
  assert.equal((await jobs.wait(job)).outcome, "committed");
  // Each page once, and the document's own text.
  assert.equal(embedder.texts, 26);
  assert.equal((await index.find({ words: "page", limit: 5 })).hits.length, 1);
});

it("goes on with an earlier program's job, whose document its blob source has", async (t) => {
  const { dir, embedder, open } = await setup(t);
  const text = "a red lantern";
  const blobSource = { uri: join(dir, "blobs") };
  await mkdir(join(blobSource.uri, "sha256"), { recursive: true });
  await writeFile(join(blobSource.uri, "sha256", sha256Hex(text)), text);
  const first = await open({ blobSource });
  // It ends before it starts on the document.
  await (await first.queue()).stop();
  const { job } = await first.submit({
    documents: { id: "one", sha256: sha256Hex(text), mediaType: "text/markdown" },
  });
  await first.close();

  const index = await openIndex({ backend: "local", dir, embedder, fields, blobSource });
  t.after(() => index.close());
  assert.equal(await index.get({ id: "one" }), null);
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  assert.equal((await index.get({ id: "one", text: {} }))?.text?.content.trim(), text);
});

it("answers at once for a paused job, and knows no job of another collection", async (t) => {
  const { dir, embedder, open } = await setup(t);
  const first = await open();
  const job = await pausedJob(await first.queue(), note("one", "red lantern"));
  await first.close();

  const index = await openIndex({ backend: "local", dir, embedder, fields });
  t.after(() => index.close());
  assert.equal((await waitForJob(index, job)).outcome, "paused");
  const other = await openIndex({ backend: "local", dir, embedder, fields, collection: "other" });
  t.after(() => other.close());
  await assert.rejects(waitForJob(other, job), { code: "not_found", hint: /"default"/ });
  await index.controlJob(job, "resume");
  assert.equal((await waitForJob(index, job)).outcome, "committed");
});
