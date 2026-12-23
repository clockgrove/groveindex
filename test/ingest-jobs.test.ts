import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Queued, SyncDocument } from "../src/contract.ts";
import { localIngestFiles } from "../src/ingest-files.ts";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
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
