import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { until } from "./helpers/until.ts";
import type { IngestRequest, Queued, SyncDocument } from "../src/contract.ts";
import { GroveIndexError } from "../src/errors.ts";
import { localIngestFiles } from "../src/ingest-files.ts";
import type { IngestJobs } from "../src/ingest-jobs.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
import type { RouteClient } from "../src/hosted/route.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { sha256Hex } from "../src/source.ts";
import { Tenant } from "../src/tenant.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { hostedSpace, scriptedRoute } from "./helpers/hosted.ts";
import { CountingEmbedder } from "./helpers/source.ts";

const fields = { shelf: "string" } as const;
const note = (id: string, markdown: string) => ({ id, markdown, fields: { shelf: "a" } });

async function setup(t: TestContext) {
  const dir = await tempDir("jobs");
  const embedder = new CountingEmbedder();
  const indexes: LocalIndex[] = [];
  t.after(async () => {
    for (const index of indexes) await index.close();
    await cleanup(dir);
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

it("ends with the last write of a document, whether a job or a direct call made it", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const first = await jobs.submit({ documents: note("doc", "version one") });
  await jobs.control(first.job, "pause");
  const second = await jobs.submit({ documents: note("doc", "version two") });
  await jobs.wait((second as Queued).job);
  await jobs.control(first.job, "resume");
  assert.equal((await jobs.wait((first as Queued).job)).superseded, 1);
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

it("saves a document again that a finishing job dropped before the ledger named it", async (t) => {
  const { dir, open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const files = localIngestFiles(dir);
  const { queue } = jobs as unknown as { queue: { submit(...args: unknown[]): Promise<string> } };
  const submit = queue.submit.bind(queue);
  let dropped = 0;
  queue.submit = async (...args) => {
    const job = await submit(...args);
    for await (const { name } of files.list()) {
      await files.drop(name);
      dropped++;
    }
    return job;
  };
  const documents = Array.from({ length: 10 }, (_, i) => note(`n${i}`, `lantern ${i}`));
  const { job } = await jobs.submit({ documents });
  assert.equal(dropped, 10);
  assert.equal((await jobs.wait(job)).committed, 10);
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

it("finishes a bucket's jobs after a tenant restart, reading a source by its hash", {
  timeout: 120_000,
}, async (t) => {
  const s3 = await startConditionalS3(t);
  const root = await tempDir("jobs-blobs");
  t.after(() => cleanup(root));
  const bytes = Buffer.from("# Lantern\n\nA red lantern on a porch.");
  await mkdir(join(root, "sha256"));
  await writeFile(join(root, "sha256", sha256Hex(bytes)), bytes);
  const store = withServerHttp({
    uri: `s3://${s3.bucket}/jobs`,
    options: { endpoint: s3.endpoint, region: s3.region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  });
  const open = () =>
    Tenant.open({
      store,
      embedder: "scripted",
      blobSource: { uri: root },
    });
  let tenant = await open();
  let index = tenant.indexes.get("default") as LocalIndex;
  const { job } = await (await index.jobs()).submit({
    documents: [
      { id: "porch", sha256: sha256Hex(bytes), mediaType: "text/markdown" },
      { id: "gate", markdown: "A green gate." },
    ],
  });
  await tenant.close();

  tenant = await open();
  try {
    index = tenant.indexes.get("default") as LocalIndex;
    const done = await (await index.jobs()).wait(job);
    assert.deepEqual([done.outcome, done.committed], ["committed", 2]);
    assert.equal((await index.find({ words: "lantern" })).hits[0]?.id, "porch");
    assert.equal((await index.status()).documents, 2);
  } finally {
    await tenant.close();
  }
});

/** The texts of the documents that commits write, whether a search has the time to see them or not. */
function writes(t: TestContext) {
  const texts = new Set<string>();
  const replacePaths = LanceStore.prototype.replacePaths;
  t.mock.method(
    LanceStore.prototype,
    "replacePaths",
    function (this: LanceStore, ...args: Parameters<LanceStore["replacePaths"]>) {
      for (const { text } of args[2]) if (text) texts.add(text.trim());
      return replacePaths.apply(this, args);
    },
  );
  return texts;
}

const waits = (jobs: IngestJobs, job: string) =>
  until(async () => (await jobs.status(job)).blocked?.code === "conflict");
const pausedJob = async (jobs: IngestJobs, documents: IngestRequest["documents"]) => {
  const { job } = await jobs.submit({ documents });
  await jobs.control(job, "pause");
  return job;
};

/** A job whose one document waits for a paused later write of it. */
async function overlapping(t: TestContext, place: "folder" | "bucket" = "folder") {
  const { dir, open } = await setup(t);
  const s3 = place === "bucket" ? await startConditionalS3(t) : undefined;
  const written = writes(t);
  const index = s3
    ? ((await openIndex({
        backend: "local",
        dir,
        store: withServerHttp({
          uri: `s3://${s3.bucket}/jobs`,
          options: { endpoint: s3.endpoint, region: s3.region },
          credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
          env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
        }) as LocalIndexOptions["store"],
        embedder: new CountingEmbedder(),
        fields,
      })) as LocalIndex)
    : await open();
  if (s3) t.after(() => index.close());
  const steps = new Map<string, number>();
  const jobs = await index.jobs({
    // A pause can leave a claim that has to run out first.
    claimMs: 3000,
    onStep: (job) => steps.set(job, (steps.get(job) ?? 0) + 1),
  });
  const earlier = await pausedJob(jobs, note("doc", "public words"));
  const later = await pausedJob(jobs, note("doc", "private words"));
  await jobs.control(earlier, "resume");
  await waits(jobs, earlier);
  assert.equal((await jobs.status(earlier)).embedded, 1);
  assert.equal(await textOf(index, "doc"), undefined);
  return { index, jobs, earlier, later, steps, written };
}
const broken = (id: string) => ({ ...note(id, "x"), fields: { shelf: 3 } });
const PUBLIC = "public words";
const PRIVATE = "private words";

it("indexes the last good version when a later one fails", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const earlier = await pausedJob(jobs, note("doc", PUBLIC));
  const bad = await jobs.submit({ documents: broken("doc") });
  assert.equal((await jobs.wait(bad.job)).outcome, "failed");
  await jobs.control(earlier, "resume");
  const done = await jobs.wait(earlier);
  assert.deepEqual([done.outcome, done.committed, done.superseded], ["committed", 1, 0]);
  assert.equal(await textOf(index, "doc"), PUBLIC);
  assert.notEqual((await jobs.submit({ documents: broken("doc") })).job, bad.job);
});

/** Each write to a bucket takes seconds here. */
const daily = !process.env.GROVEINDEX_TEST_PROOFS && "run daily; set GROVEINDEX_TEST_PROOFS=1";
for (const place of ["folder", "bucket"] as const) {
  const o = { timeout: 120_000, skip: place === "bucket" && daily };
  it(`never writes a version in a ${place} that a later one replaces`, o, async (t) => {
    const { index, jobs, earlier, later, written } = await overlapping(t, place);
    await jobs.control(later, "resume");
    assert.equal((await jobs.wait(later)).committed, 1);
    const first = await jobs.wait(earlier);
    assert.deepEqual([first.committed, first.superseded], [0, 1]);
    assert.equal(await textOf(index, "doc"), PRIVATE);
    assert.deepEqual([...written], [PRIVATE]);
  });

  it(`indexes a version in a ${place} once the later one is cancelled`, o, async (t) => {
    const { index, jobs, earlier, later, written } = await overlapping(t, place);
    await jobs.control(later, "cancel");
    assert.equal((await jobs.wait(earlier)).committed, 1);
    assert.equal(await textOf(index, "doc"), PUBLIC);
    assert.deepEqual([...written], [PUBLIC]);
  });
}

it("never writes a version while a later one waits for a busy service", async (t) => {
  const { open } = await setup(t);
  const written = writes(t);
  const embedder = new CountingEmbedder();
  let busy = true;
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    if (busy && texts.some((text) => text.includes(PRIVATE)))
      throw new GroveIndexError("rate_limited", "Busy.", { details: { retryAfterMs: 1000 } });
    return embedTexts(texts);
  };
  const index = await open({ embedder });
  const jobs = await index.jobs();
  const earlier = await pausedJob(jobs, note("doc", PUBLIC));
  const later = (await jobs.submit({ documents: note("doc", PRIVATE) })).job;
  await jobs.control(earlier, "resume");
  await waits(jobs, earlier);
  busy = false;
  assert.equal((await jobs.wait(later)).committed, 1);
  assert.equal((await jobs.wait(earlier)).superseded, 1);
  assert.equal(await textOf(index, "doc"), PRIVATE);
  assert.deepEqual([...written], [PRIVATE]);
});

it("never writes a version that waited when its document was removed", async (t) => {
  const { index, jobs, earlier, later, written } = await overlapping(t);
  await index.remove("doc");
  assert.equal((await jobs.wait(earlier)).superseded, 1);
  await jobs.control(later, "resume");
  assert.equal((await jobs.wait(later)).superseded, 1);
  assert.equal(await textOf(index, "doc"), undefined);
  assert.deepEqual([...written], []);
});

it("takes the request of a job that waits, sent again, as the last write", async (t) => {
  const { index, jobs, earlier, later } = await overlapping(t);
  const again = (await jobs.submit({ documents: note("doc", PUBLIC) })).job;
  assert.notEqual(again, earlier);
  await jobs.control(later, "resume");
  assert.equal((await jobs.wait(again)).committed, 1);
  assert.equal((await jobs.wait(later)).superseded, 1);
  assert.equal((await jobs.wait(earlier)).superseded, 1);
  assert.equal(await textOf(index, "doc"), PUBLIC);
});

it("looks at jobs that wait only when another job has ended", async (t) => {
  const { jobs, earlier, later, steps } = await overlapping(t);
  const ids = Array.from({ length: 20 }, (_, i) => `doc-${i}`);
  const held: string[] = [earlier];
  for (const id of ids) held.push(await pausedJob(jobs, note(id, `old ${id}`)));
  const all = await pausedJob(
    jobs,
    ids.map((id) => note(id, `new ${id}`)),
  );
  for (const job of held.slice(1)) await jobs.control(job, "resume");
  for (const job of held) await waits(jobs, job);
  steps.clear();
  await jobs.control(all, "resume");
  assert.equal((await jobs.wait(all)).committed, ids.length);
  for (const job of held.slice(1)) assert.equal((await jobs.wait(job)).superseded, 1);
  for (const job of held.slice(1)) assert.ok(steps.get(job)! <= 3, `${steps.get(job)} steps`);
  // The first still waits, and was looked at once for each job that ended.
  await waits(jobs, earlier);
  assert.ok((steps.get(earlier) ?? 0) <= held.length);
  await jobs.control(later, "cancel");
  assert.equal((await jobs.wait(earlier)).committed, 1);
});

it("still holds a version back after a restart, and commits its neighbours", async (t) => {
  const { open } = await setup(t);
  const written = writes(t);
  let index = await open();
  let jobs = await index.jobs();
  const earlier = await pausedJob(jobs, [note("doc", PUBLIC), note("other", "green door")]);
  const later = await pausedJob(jobs, note("doc", PRIVATE));
  await jobs.control(earlier, "resume");
  await waits(jobs, earlier);
  await index.close();
  index = await open();
  jobs = await index.jobs();
  await waits(jobs, earlier);
  const status = await jobs.status(earlier);
  assert.deepEqual([status.committed, status.embedded], [1, 1]);
  assert.equal(await textOf(index, "other"), "green door");
  await jobs.control(later, "resume");
  assert.equal((await jobs.wait(earlier)).superseded, 1);
  assert.deepEqual([...written], ["green door", PRIVATE]);
});

/** A job that no process works on until one is told to resume it. */
async function unstarted(open: () => Promise<LocalIndex>, document: SyncDocument) {
  const jobs = await (await open()).jobs();
  await jobs.stop();
  return ((await jobs.sync({ documents: [document] })) as Queued).job;
}

it("commits a queued removal although a later put is open, and that put adds the document again", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const a = listed("a", "red lantern");
  await jobs.wait(((await jobs.sync({ documents: [a] })) as Queued).job);
  const removal = ((await jobs.sync({ documents: [] })) as Queued).job;
  await jobs.control(removal, "pause");
  // The put finds the document as it is still indexed, and is stopped before it is committed.
  const put = await unstarted(open, a);
  const { laterIngest } = LanceStore.prototype;
  const look = t.mock.method(
    LanceStore.prototype,
    "laterIngest",
    async function (this: LanceStore, ...args: Parameters<LanceStore["laterIngest"]>) {
      look.mock.restore();
      await jobs.control(put, "pause");
      return laterIngest.apply(this, args);
    },
  );
  await jobs.control(put, "resume");
  assert.equal((await jobs.wait(put)).embedded, 1);
  assert.equal(await textOf(index, "a"), "red lantern");
  await jobs.control(removal, "resume");
  const removed = await jobs.wait(removal);
  assert.deepEqual([removed.committed, removed.superseded], [1, 0]);
  assert.equal(await textOf(index, "a"), undefined);
  await jobs.control(put, "resume");
  assert.equal((await jobs.wait(put)).committed, 1);
  assert.equal(await textOf(index, "a"), "red lantern");
});

it("indexes a document again whose removal another process commits while the put looks at it", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const a = listed("a", "red lantern");
  await jobs.wait(((await jobs.sync({ documents: [a] })) as Queued).job);
  const removal = ((await jobs.sync({ documents: [] })) as Queued).job;
  await jobs.control(removal, "pause");
  const other = await (await open()).jobs();
  const put = await unstarted(open, a);
  const { sourcesByPaths } = LanceStore.prototype;
  const look = t.mock.method(
    LanceStore.prototype,
    "sourcesByPaths",
    async function (this: LanceStore, ...args: Parameters<LanceStore["sourcesByPaths"]>) {
      const rows = await sourcesByPaths.apply(this, args);
      if (rows.length) {
        look.mock.restore();
        await other.control(removal, "resume");
        assert.equal((await other.wait(removal)).committed, 1);
      }
      return rows;
    },
  );
  await jobs.control(put, "resume");
  assert.equal((await jobs.wait(put)).committed, 1);
  assert.equal((await jobs.status(removal)).committed, 1);
  assert.equal(await textOf(index, "a"), "red lantern");
});

it("records no sync that a later one replaced a part of, and never an older one over a newer", async (t) => {
  const { open } = await setup(t);
  const index = await open();
  const jobs = await index.jobs();
  const b = listed("b", "blue gate");
  const [first, second] = [
    { documents: [listed("a", "red lantern"), b], head: "h1" },
    { documents: [listed("a", "green door"), b], head: "h2" },
  ];
  const one = ((await jobs.sync(first)) as Queued).job;
  await jobs.control(one, "pause");
  await jobs.wait(((await jobs.sync(second)) as Queued).job);
  await jobs.control(one, "resume");
  const done = await jobs.wait(one);
  assert.deepEqual([done.committed, done.superseded], [1, 1]);
  assert.equal(await textOf(index, "a"), "green door");
  assert.equal(await textOf(index, "b"), "blue gate");
  // The next sync finds everything there, and records it.
  assert.equal((await index.status()).builtFrom ?? undefined, undefined);
  assert.equal("job" in (await jobs.sync(second)), false);
  assert.equal((await index.status()).builtFrom?.head, "h2");
});

/** A hosted space that tells how many documents it embedded at once. */
function busySpace() {
  const route = scriptedRoute();
  const seen = { running: 0, most: 0 };
  const embedder = hostedSpace((ctx) => {
    const client = route.factory(ctx) as RouteClient;
    return {
      async embed(...args: Parameters<RouteClient["embed"]>) {
        seen.most = Math.max(seen.most, ++seen.running);
        await setTimeout(50);
        seen.running--;
        return client.embed(...args);
      },
    };
  });
  return { embedder, seen };
}

it("converts the documents of a hosted space some at a time, with few reads", async (t) => {
  const { open } = await setup(t);
  const { embedder, seen } = busySpace();
  const index = await open({ embedder });
  const jobs = await index.jobs();
  // A bucket takes this long.
  const { cachedVectors } = LanceStore.prototype;
  const look = t.mock.method(
    LanceStore.prototype,
    "cachedVectors",
    async function (this: LanceStore, ...args: Parameters<LanceStore["cachedVectors"]>) {
      await setTimeout(20);
      return cachedVectors.apply(this, args);
    },
  );
  const documents = Array.from({ length: 16 }, (_, i) => note(`n${i}`, `lantern ${i}`));
  const done = await jobs.wait((await jobs.submit({ documents })).job);
  assert.equal(done.committed, 16);
  assert.ok(typeof done.price === "object" && done.price.usd > 0);
  assert.ok(seen.most > 4, `at once: ${seen.most}`);
  // One by one it takes 64.
  assert.ok(look.mock.callCount() < 32, `reads: ${look.mock.callCount()}`);
  for (const [i, { id }] of documents.entries())
    assert.equal(await textOf(index, id), `lantern ${i}`);
});

it("converts one document at a time when a space has vendor jobs, which two could each start", async (t) => {
  const { open } = await setup(t);
  const { embedder, seen } = busySpace();
  const unused = async () => assert.fail("no media to send");
  const jobs = { inputs: ["video" as const], pollIntervalMs: 0, timeoutMs: 1000 };
  const index = await open({
    embedder: Object.assign(embedder, { jobs: { ...jobs, submit: unused, poll: unused } }),
  });
  const queue = await index.jobs();
  const documents = Array.from({ length: 4 }, (_, i) => note(`n${i}`, `lantern ${i}`));
  assert.equal((await queue.wait((await queue.submit({ documents })).job)).committed, 4);
  assert.equal(seen.most, 1);
});
