import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Queued } from "../src/contract/jobs.ts";
import type { SyncDocument } from "../src/contract/sync.ts";
import { GroveIndexError } from "../src/errors.ts";
import { IngestLedger } from "../src/ingest-ledger.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
import { withServerHttp } from "../src/open-store.ts";
import { sha256Hex } from "../src/source.ts";
import type { FieldValue, FilterTerm } from "../src/store.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { pausedJob } from "./helpers/jobs.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder } from "./helpers/source.ts";
import { until } from "./helpers/until.ts";

const fields = { shelf: "string", size: "number", tags: "strings", release: "version" } as const;
type Values = Record<string, FieldValue>;
const note = (id: string, markdown: string, values: Values) => ({ id, markdown, fields: values });
const broken = (id: string) => ({ ...note(id, "x", {}), fields: { shelf: 3 } });
const shelf = (value: string): FilterTerm[] => [{ field: "shelf", op: "=", value }];

async function setup(t: TestContext) {
  const dir = await tempDir("queued-edits");
  const indexes: LocalIndex[] = [];
  t.after(async () => {
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  const open = async (o: Partial<LocalIndexOptions> = {}) => {
    // A bucket's tables and queue, kept in a folder where each write is quick.
    const embedder = o.embedder ?? new CountingEmbedder();
    const store =
      o.store ??
      (await LanceStore.open(dir, {
        embedders: [embedder as CountingEmbedder],
        fields,
        bucketTables: true,
      }));
    const index = await LocalIndex.open({ dir, fields, ...o, embedder, store });
    indexes.push(index);
    // A pause can leave a claim that has to run out first.
    const jobs = await index.jobs({ claimMs: 3_000 });
    /** A job that waits for `resume`. */
    const queue = (documents: ReturnType<typeof note> | ReturnType<typeof broken>) =>
      pausedJob(jobs, documents);
    const run = async (job: string) => {
      await jobs.control(job, "resume");
      return jobs.wait(job);
    };
    const held = async (id: string) => {
      const [hit] = (await index.find({ filter: [{ field: "id", op: "=", value: id }] })).hits;
      return hit && { text: hit.text?.trim(), fields: hit.fields };
    };
    return { index, jobs, queue, run, held };
  };
  return { dir, open };
}

it("takes back queued documents that a removal by filter is for", async (t) => {
  const { open } = await setup(t);
  const { index, queue, run, held } = await open();
  await index.put(note("both", "old", { shelf: "a" }));
  await index.put(note("moved", "old", { shelf: "a" }));
  const jobs = {
    both: await queue(note("both", "new", { shelf: "a" })),
    only: await queue(note("only", "new", { shelf: "a" })),
    moved: await queue(note("moved", "new", { shelf: "b" })),
    other: await queue(note("other", "new", { shelf: "b" })),
  };
  const { removed, queued } = await index.remove({ filter: shelf("a") });
  assert.deepEqual([removed, queued], [2, 2]);
  for (const job of [jobs.both, jobs.only]) assert.equal((await run(job)).superseded, 1);
  for (const job of [jobs.moved, jobs.other]) assert.equal((await run(job)).committed, 1);
  assert.equal(await held("both"), undefined);
  assert.equal(await held("only"), undefined);
  assert.equal((await held("moved"))?.text, "new");
  assert.equal((await held("other"))?.text, "new");
});

it("sets a patch by filter or id on queued documents once they are indexed", async (t) => {
  const { open } = await setup(t);
  const { index, jobs, queue, run, held } = await open();
  const first = note("a", "words", { shelf: "a", size: 1 });
  const job = await queue(first);
  const missed = await queue(note("b", "words", { shelf: "b" }));
  assert.deepEqual(await index.patch({ filter: shelf("a") }, { shelf: "c" }), {
    patched: 0,
    queued: 1,
  });
  // Later filters see what the patch before them set.
  assert.equal((await index.patch({ filter: shelf("a") }, { size: 9 })).queued, 0);
  assert.equal((await index.patch({ filter: shelf("c") }, { size: 2 })).queued, 1);
  assert.equal((await index.patch("a", { tags: ["x"] })).queued, 1);
  // The same request is a new write, not the one that was patched.
  const again = await jobs.submit({ documents: first });
  assert.notEqual(again.job, job);
  await jobs.control(again.job, "cancel");
  assert.equal((await run(job)).committed, 1);
  assert.equal((await run(missed)).committed, 1);
  assert.deepEqual((await held("a"))?.fields, { shelf: "c", size: 2, tags: ["x"] });
  assert.deepEqual((await held("b"))?.fields, { shelf: "b" });
  const back = await jobs.submit({ documents: first });
  assert.equal((await jobs.wait(back.job)).committed, 1);
  assert.deepEqual((await held("a"))?.fields, first.fields);
});

it("patches a document whose queued version is the one that is indexed", async (t) => {
  const { open } = await setup(t);
  const { index, jobs, queue, run, held } = await open();
  const doc = note("a", "words", { shelf: "a" });
  await index.put(doc);
  const job = await queue(doc);
  assert.deepEqual(await index.patch({ filter: shelf("a") }, { size: 5 }), {
    patched: 1,
    queued: 1,
  });
  assert.equal((await run(job)).committed, 1);
  assert.deepEqual((await held("a"))?.fields, { shelf: "a", size: 5 });
  assert.equal((await jobs.wait((await jobs.submit({ documents: doc })).job)).committed, 1);
  assert.deepEqual((await held("a"))?.fields, { shelf: "a" });
});

it("judges each waiting version by its own fields, whether the last succeeds or fails", async (t) => {
  const { open } = await setup(t);
  const { index, queue, run, held } = await open();
  const cases = [
    // The last version goes, and nothing before it comes back.
    { id: "last", shelves: ["b", "a"], bad: false, expected: undefined },
    // The last one stays, and only it can be indexed.
    { id: "first", shelves: ["a", "b"], bad: false, expected: "version 1" },
    { id: "failed", shelves: ["a"], bad: true, expected: undefined },
    { id: "kept", shelves: ["b", "b"], bad: true, expected: "version 1" },
  ];
  const waiting: { id: string; jobs: string[]; expected: string | undefined }[] = [];
  for (const { id, shelves, bad, expected } of cases) {
    await index.put(note(id, "indexed", { shelf: "a" }));
    const jobs: string[] = [];
    for (const [n, value] of shelves.entries())
      jobs.push(await queue(note(id, `version ${n}`, { shelf: value })));
    if (bad) jobs.push(await queue(broken(id)));
    waiting.push({ id, jobs, expected });
  }
  await index.put(note("behind", "indexed", { shelf: "z" }));
  const behind = await queue(note("behind", "queued", { shelf: "a" }));
  assert.deepEqual(
    await index.remove({ filter: shelf("a") }).then(({ removed, queued }) => [removed, queued]),
    [5, 4],
  );
  // What the last write of it would have made goes, so the version before does too.
  assert.equal(await held("behind"), undefined);
  assert.equal((await run(behind)).superseded, 1);
  for (const { id, jobs, expected } of waiting) {
    for (const job of jobs.reverse()) await run(job);
    assert.equal((await held(id))?.text, expected, id);
  }
});

it("matches a queued document exactly when it matches once indexed", {
  timeout: 120_000,
}, async (t) => {
  const { open } = await setup(t);
  const { index, jobs, queue, run } = await open();
  const strings = ["", "a", "B", "b", "ab", "é", "\uff5e", "\u{1f98a}", "\u{1f98a}a", "it's"];
  const values: Values[] = [
    {},
    ...strings.map((value) => ({ shelf: value })),
    ...[-1.5, 0, 2, 10].map((size) => ({ size })),
    { tags: [] },
    { tags: ["a"] },
    { tags: ["a", "\u{1f98a}"] },
    ...["2", "10", "v3", "v10", "1.2.0"].map((release) => ({ release })),
  ];
  const text = ["=", "!=", "<", ">"] as const;
  const terms: FilterTerm[] = [
    ...["a", "b", "\uff5e", "\u{1f98a}", ""].flatMap((value) =>
      text.map((op) => ({ field: "shelf", op, value })),
    ),
    { field: "shelf", op: "in", value: ["a", "\u{1f98a}"] },
    { field: "shelf", op: "in", value: [] },
    ...([...text, "<=", ">="] as const).flatMap((op) =>
      [0, 2, 3.5].map((value) => ({ field: "size", op, value })),
    ),
    { field: "size", op: "in", value: [2, 10] },
    ...["a", "\u{1f98a}", "none"].map((value) => ({ field: "tags", op: "has" as const, value })),
    ...["3", "v5", "10"].flatMap((value) => text.map((op) => ({ field: "release", op, value }))),
  ];
  const documents = values.map((held, i) => note(`d${String(i).padStart(2, "0")}`, `n ${i}`, held));
  const job = await queue(documents as never);
  const { LocalIndex: Local } = await import("../src/local.ts");
  const select = (filter: FilterTerm[]) =>
    (
      Local.prototype as unknown as {
        selectWrites(
          this: LocalIndex,
          selector: { filter: FilterTerm[] },
          remove: boolean,
        ): Promise<{ rows: { path: string }[]; items: { id: string }[] }>;
      }
    ).selectWrites.call(index, { filter }, false);
  const queued = [];
  for (const term of terms) queued.push((await select([term])).items.map(({ id }) => id).sort());
  assert.equal((await run(job)).committed, documents.length);
  await jobs.stop();
  for (const [i, term] of terms.entries())
    assert.deepEqual(
      queued[i],
      (await select([term])).rows.map(({ path }) => path).sort(),
      JSON.stringify(term),
    );
  assert.ok(queued.some((ids) => ids.length > 1));
});

it("patches a document while it is embedded, and after another process takes it over", async (t) => {
  const { open } = await setup(t);
  const embedder = new CountingEmbedder();
  const began = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    if (texts.some((text) => text.includes("slow"))) {
      began.resolve();
      await go.promise;
    }
    return embedTexts(texts);
  };
  const first = await open({ embedder });
  const slow = (await first.jobs.submit({ documents: note("a", "slow words", { shelf: "a" }) }))
    .job;
  await began.promise;
  assert.equal((await first.index.patch({ filter: shelf("a") }, { size: 1 })).queued, 1);
  const waiting = await first.queue(note("b", "words", { shelf: "a" }));
  assert.equal((await first.index.patch({ filter: shelf("a") }, { size: 2 })).queued, 2);
  go.resolve();
  assert.equal((await first.jobs.wait(slow)).committed, 1);
  assert.deepEqual((await first.held("a"))?.fields, { shelf: "a", size: 2 });
  await first.index.close();
  const second = await open();
  assert.equal((await second.run(waiting)).committed, 1);
  assert.deepEqual((await second.held("b"))?.fields, { shelf: "a", size: 2 });
});

it("changes indexed and queued documents in a bucket together or not at all", {
  timeout: 120_000,
}, async (t) => {
  const { open } = await setup(t);
  const s3 = await startConditionalS3(t);
  const store = withServerHttp({
    uri: `s3://${s3.bucket}/edits`,
    options: { endpoint: s3.endpoint, region: s3.region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  }) as LocalIndexOptions["store"];
  const { index, queue, held, run } = await open({ store });
  await index.put(note("a", "old", { shelf: "a" }));
  const job = await queue(note("a", "new", { shelf: "a" }));
  for (const write of [
    () => index.remove({ filter: shelf("a") }),
    () => index.patch({ filter: shelf("a") }, { size: 1 }),
  ]) {
    const failing = t.mock.method(LanceStore.prototype, "putIngest", async () => {
      throw new GroveIndexError("unavailable", "Stopped here.");
    });
    await assert.rejects(write, /Stopped here/);
    failing.mock.restore();
    assert.deepEqual(await held("a"), { text: "old", fields: { shelf: "a" } });
  }
  assert.equal((await run(job)).committed, 1);
  assert.deepEqual(await held("a"), { text: "new", fields: { shelf: "a" } });
});

it("finishes a removal in a folder that stopped halfway when it is asked again", async (t) => {
  const { open } = await setup(t);
  const first = await open();
  // Only the queued version matches, so the queue has to keep it until the other is gone.
  await first.index.put(note("a", "old", { shelf: "b" }));
  const job = await first.queue(note("a", "new", { shelf: "a" }));
  const failing = t.mock.method(LanceStore.prototype, "putIngest", async () => {
    throw new GroveIndexError("unavailable", "Stopped here.");
  });
  await assert.rejects(first.index.remove({ filter: shelf("a") }), /Stopped here/);
  failing.mock.restore();
  await first.index.close();
  const { index, held, run } = await open();
  assert.equal((await index.remove({ filter: shelf("a") })).queued, 1);
  assert.equal((await run(job)).superseded, 1);
  assert.equal(await held("a"), undefined);
});

it("leaves the queued documents of a sync and of other collections alone", async (t) => {
  const { open } = await setup(t);
  const { index, jobs, held, run } = await open();
  const other = await open({ collection: "other" });
  const theirs = await other.queue(note("a", "theirs", { shelf: "a" }));
  const text = "listed words";
  const listed: SyncDocument = {
    id: "listed",
    uri: "doc://listed",
    version: sha256Hex(text),
    fields: { shelf: "a" },
    content: {
      sha256: sha256Hex(text),
      views: [{ view: "body", kind: "text", sha256: sha256Hex(text), text }],
    },
  };
  const { job } = (await jobs.sync({ documents: [listed] })) as Queued;
  await jobs.control(job, "pause");
  const { removed, queued } = await index.remove({ filter: shelf("a") });
  assert.deepEqual([removed, queued], [0, 0]);
  assert.equal((await index.patch({ filter: shelf("a") }, { size: 3 })).queued, 1);
  assert.equal((await run(job)).committed, 1);
  assert.deepEqual((await held("listed"))?.fields, { shelf: "a", size: 3 });
  assert.equal((await other.run(theirs)).committed, 1);
  assert.deepEqual((await other.held("a"))?.fields, { shelf: "a" });
  // The listing's own value is not what is there, so it is written again.
  assert.ok("job" in (await jobs.sync({ documents: [listed] })));
});

/** The files of the store that hold a text. */
async function holding(dir: string, text: string) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const names = files.filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  const found = [];
  for (const name of names) if ((await readFile(name)).includes(text)) found.push(name);
  return found;
}
const SECRET = "zebrafishpassphrase";

it("leaves no copy of a version that was held back when a removal by filter took it", async (t) => {
  const { dir, open } = await setup(t);
  const { index, jobs, queue, run, held } = await open();
  const own = `${SECRET}shelf`;
  const earlier = await queue(note("a", `text ${SECRET}`, { shelf: own }));
  const later = await queue(note("a", "other", { shelf: "z" }));
  await jobs.control(earlier, "resume");
  await until(async () => (await jobs.status(earlier)).blocked?.code === "conflict");
  assert.ok((await holding(dir, SECRET)).length > 0);
  const { removed, queued } = await index.remove({ filter: shelf(own) });
  assert.deepEqual([removed, queued], [0, 1]);
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(dir, SECRET), []);
  assert.equal((await jobs.wait(earlier)).superseded, 1);
  assert.equal((await run(later)).committed, 1);
  assert.equal((await held("a"))?.text, "other");
});

it("takes back a document by filter while it is embedded", async (t) => {
  const { dir, open } = await setup(t);
  const embedder = new CountingEmbedder();
  const began = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    if (texts.some((text) => text.includes(SECRET))) {
      began.resolve();
      await go.promise;
    }
    return embedTexts(texts);
  };
  const { index, jobs, held } = await open({ embedder });
  const { job } = await jobs.submit({ documents: note("a", `text ${SECRET}`, { shelf: "a" }) });
  await began.promise;
  assert.equal((await index.remove({ filter: shelf("a") })).queued, 1);
  go.resolve();
  assert.equal((await jobs.wait(job)).superseded, 1);
  assert.equal(await held("a"), undefined);
  // Its worker may still be putting its result away.
  await jobs.stop();
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(dir, SECRET), []);
});

it("keeps no field or patch of a queued document once it is indexed or removed", async (t) => {
  const { dir, open } = await setup(t);
  const { index, queue, run, held } = await open();
  const job = await queue(note("a", "words", { shelf: `${SECRET}one` }));
  await index.patch("a", { tags: [`${SECRET}two`] });
  const { store } = index as unknown as { store: LanceStore };
  const kept = async () => JSON.stringify(await new IngestLedger(store).read(job));
  assert.match(await kept(), new RegExp(`${SECRET}one.*${SECRET}two`));
  assert.equal((await run(job)).committed, 1);
  assert.ok(!(await kept()).includes(SECRET));
  assert.deepEqual((await held("a"))?.fields, { shelf: `${SECRET}one`, tags: [`${SECRET}two`] });
  await index.remove("a");
  assert.deepEqual(await index.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await holding(dir, SECRET), []);
});
