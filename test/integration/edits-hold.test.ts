/** A patch or removal holds when it is answered, also while a save of the document waits. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Queued } from "../../src/contract/jobs.ts";
import type { SyncDocument } from "../../src/contract/sync.ts";
import { Ledger, type Work } from "../../src/ledger.ts";
import { Follower } from "../../src/folder-copy.ts";
import { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { sha256Hex } from "../../src/source.ts";
import type { FieldValue, FilterTerm } from "../../src/store.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { pausedJob } from "../helpers/jobs.ts";
import { CountingEmbedder } from "../helpers/source.ts";

const fields = { shelf: "string", size: "number", tags: "strings" } as const;
type Values = Record<string, FieldValue>;
const note = (id: string, markdown: string, values: Values) => ({ id, markdown, fields: values });
const shelf = (value: string): FilterTerm[] => [{ field: "shelf", op: "=", value }];

async function setup(t: TestContext) {
  const dir = await tempDir("edits-hold");
  const indexes: LocalIndex[] = [];
  t.after(async () => {
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  const open = async () => {
    const index = await LocalIndex.open({ dir, fields, embedder: new CountingEmbedder() });
    indexes.push(index);
    const jobs = await index.jobs();
    /** A save that waits until `run`. */
    const waiting = (documents: Parameters<typeof pausedJob>[1]) => pausedJob(jobs, documents);
    const run = async (job: string) => {
      await jobs.control(job, "resume");
      return jobs.wait(job);
    };
    const held = async (id: string) => {
      const [hit] = (await index.find({ filter: [{ field: "id", op: "=", value: id }] })).hits;
      return hit && ({ text: hit.text?.trim(), ...hit.fields } as Values);
    };
    /** The documents a search with this filter shows. */
    const shown = async (value: string) =>
      (await index.find({ filter: shelf(value), limit: 100 })).hits.map(({ id }) => id).sort();
    return { index, jobs, waiting, run, held, shown };
  };
  /** Work as a program that was killed before its step left it in the ledger. */
  const left = (documents: Work[]) => {
    const ledger = new Ledger(dir);
    try {
      ledger.queue({ job: `left-${ledger.last()}`, collection: "default", documents });
    } finally {
      ledger.close();
    }
  };
  return { dir, open, left };
}

test("a patch holds when it is answered, and the waiting save lands with it", async (t) => {
  const { open } = await setup(t);
  const { index, waiting, run, held, shown } = await open();
  await index.put([
    note("a", "old", { shelf: "open" }),
    note("b", "old", { shelf: "open" }),
    note("c", "old", { shelf: "shut" }),
  ]);
  const jobs = [
    await waiting(note("a", "new", { shelf: "open" })),
    await waiting(note("b", "new", { shelf: "open" })),
    // Only the indexed one is on the shelf, and only the waiting one.
    await waiting(note("c", "new", { shelf: "open" })),
    await waiting(note("d", "new", { shelf: "open", size: 1 })),
  ];
  assert.deepEqual(await index.patch("a", { shelf: "shut" }), { patched: 1, queued: 1 });
  assert.deepEqual(await index.patch({ filter: shelf("open") }, { shelf: "shut", size: 2 }), {
    patched: 1,
    queued: 3,
  });
  // At once, for the documents as they are indexed.
  assert.deepEqual(await shown("open"), []);
  assert.deepEqual(await held("a"), { text: "old", shelf: "shut" });
  assert.deepEqual(await held("b"), { text: "old", shelf: "shut", size: 2 });
  assert.deepEqual(await held("c"), { text: "old", shelf: "shut" });

  // No search shows a save without the patch while the saves land.
  let landing = true;
  const seen: string[] = [];
  const looking = (async () => {
    while (landing) seen.push(...(await shown("open")));
  })();
  for (const job of jobs) assert.equal((await run(job)).committed, 1);
  landing = false;
  await looking;
  assert.deepEqual(seen, []);
  assert.deepEqual(await held("a"), { text: "new", shelf: "shut" });
  assert.deepEqual(await held("b"), { text: "new", shelf: "shut", size: 2 });
  assert.deepEqual(await held("c"), { text: "new", shelf: "shut", size: 2 });
  assert.deepEqual(await held("d"), { text: "new", shelf: "shut", size: 2 });
});

test("a removal by filter takes the indexed document at once, and the waiting save it is not for lands", async (t) => {
  const { open } = await setup(t);
  const { index, waiting, run, held, shown } = await open();
  await index.put([note("a", "old", { shelf: "open" }), note("b", "old", { shelf: "open" })]);
  const moved = await waiting(note("a", "new", { shelf: "shut" }));
  const taken = await waiting(note("b", "new", { shelf: "open" }));
  const { removed, queued } = await index.remove({ filter: shelf("open") });
  assert.deepEqual([removed, queued], [2, 1]);
  assert.deepEqual(await shown("open"), []);
  assert.equal(await held("a"), undefined);
  assert.equal((await run(moved)).committed, 1);
  assert.deepEqual(await held("a"), { text: "new", shelf: "shut" });
  // A waiting save whose document was removed never lands.
  assert.equal((await run(taken)).superseded, 1);
  assert.equal(await held("b"), undefined);

  // Only the waiting save is on this shelf: it never lands, and the indexed document stays.
  await index.put(note("c", "old", { shelf: "open" }));
  const only = await waiting(note("c", "new", { shelf: "kept" }));
  assert.deepEqual(
    await index.remove({ filter: shelf("kept") }).then(({ removed, queued }) => [removed, queued]),
    [0, 1],
  );
  assert.equal((await run(only)).superseded, 1);
  assert.deepEqual(await held("c"), { text: "old", shelf: "open" });
});

test("a waiting save that fails leaves the patched document, and the last write wins field by field", async (t) => {
  const { open } = await setup(t);
  const { index, jobs, waiting, run, held } = await open();
  await index.put(note("failing", "old", { shelf: "open" }));
  const failing = await waiting({ ...note("failing", "new", {}), fields: { shelf: 3 } } as never);
  assert.equal((await index.patch("failing", { size: 1 })).patched, 1);
  assert.equal((await run(failing)).failed, 1);
  assert.deepEqual(await held("failing"), { text: "old", shelf: "open", size: 1 });

  // Two patches in a row.
  const twice = await waiting(note("twice", "new", { shelf: "open", size: 0 }));
  await index.patch("twice", { size: 1, tags: ["x"] });
  await index.patch("twice", { size: 2 });
  // A patch, then a put: the put replaces the waiting save and what was patched on it.
  const replaced = await waiting(note("put", "waiting", { shelf: "open" }));
  await index.patch("put", { size: 1 });
  await index.put(note("put", "last", { shelf: "shut" }));
  // The paused job has nothing left to do: it has ended.
  assert.equal((await jobs.status(replaced)).outcome, "committed");
  // A put, then a patch, then a removal.
  const removed = await waiting(note("gone", "waiting", { shelf: "open" }));
  await index.patch("gone", { size: 1 });
  await index.remove("gone");

  assert.equal((await run(twice)).committed, 1);
  assert.deepEqual(await held("twice"), { text: "new", shelf: "open", size: 2, tags: ["x"] });
  assert.equal((await run(replaced)).superseded, 1);
  assert.deepEqual(await held("put"), { text: "last", shelf: "shut" });
  assert.equal((await run(removed)).superseded, 1);
  assert.equal(await held("gone"), undefined);
});

test("a patch is on the waiting save of a sync, and after another program takes the folder over", async (t) => {
  const { open } = await setup(t);
  const first = await open();
  const text = "listed words";
  const listed: SyncDocument = {
    id: "listed",
    uri: "doc://listed",
    version: sha256Hex(text),
    fields: { shelf: "open" },
    content: {
      sha256: sha256Hex(text),
      views: [{ view: "body", kind: "text", sha256: sha256Hex(text), text }],
    },
  };
  const { job } = (await first.jobs.sync({ documents: [listed] })) as Queued;
  await first.jobs.control(job, "pause");
  const pushed = await first.waiting(note("pushed", "new", { shelf: "open" }));
  assert.equal((await first.index.patch({ filter: shelf("open") }, { shelf: "shut" })).queued, 2);
  await first.index.close();

  const second = await open();
  for (const waiting of [job, pushed]) assert.equal((await second.run(waiting)).committed, 1);
  assert.deepEqual(await second.shown("open"), []);
  assert.equal((await second.held("listed"))?.shelf, "shut");
  assert.equal((await second.held("pushed"))?.shelf, "shut");
});

test("a removal or patch that finds the same change waiting is answered once it holds", async (t) => {
  const { open, left } = await setup(t);
  const { index, held } = await open();
  const ids = async () => (await index.list({ limit: 100 })).documents.map(({ id }) => id).sort();
  const details = { origin: "push" };
  const selectors = [
    ["by-id", "by-id"],
    ["by-filter", { filter: shelf("by-filter") }],
    ["all", { all: true }],
  ] as const;
  for (const [id, selector] of selectors) {
    await index.put([note(id, "words", { shelf: id }), note("kept", "words", { shelf: "kept" })]);
    left([{ id, kind: "remove", details }]);
    const all = typeof selector === "object" && "all" in selector;
    assert.equal((await index.remove(selector)).removed, all ? 2 : 1, id);
    assert.deepEqual(await ids(), all ? [] : ["kept"], id);
  }

  await index.put(note("patched", "words", { shelf: "open" }));
  left([{ id: "patched", kind: "patch", fields: { size: 1 }, details }]);
  assert.equal((await index.patch("patched", { tags: ["x"] })).patched, 1);
  assert.deepEqual(await held("patched"), { text: "words", shelf: "open", size: 1, tags: ["x"] });
});

test("a patch is in the copy when it is answered, and a follower never shows the save without it", {
  timeout: 300_000,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    savedInCopy: true,
  };
  const embedder = new CountingEmbedder();
  const open = async (store: (dir: string) => object, readOnly = false) => {
    const dir = await tempDir("edits-hold");
    cleanupLast(t, dir);
    const options = { backend: "local", dir, store: store(dir), embedder, fields, readOnly };
    const index = (await openIndex(options as Parameters<typeof openIndex>[0])) as LocalIndex;
    t.after(() => index.close());
    return { dir, index };
  };
  const shown = async (index: LocalIndex) =>
    (await index.find({ filter: shelf("open"), limit: 10 })).hits.map(({ id }) => id);

  const { index } = await open((dir) => ({ dir, copy }));
  await index.put(note("a", "old", { shelf: "open" }));
  const jobs = await index.jobs();
  const job = await pausedJob(jobs, note("a", "new", { shelf: "open" }));
  assert.deepEqual(await index.patch("a", { shelf: "shut" }), { patched: 1, queued: 1 });

  // A follower that starts now has what the copy holds.
  const dir = await tempDir("edits-hold");
  cleanupLast(t, dir);
  let following: LocalIndex | undefined;
  const follower = await Follower.start(
    dir,
    copy,
    () => {},
    () => void following?.reopen(),
  );
  t.after(() => follower.close());
  following = (await openIndex({
    backend: "local",
    dir,
    store: { dir },
    embedder,
    fields,
    readOnly: true,
  })) as LocalIndex;
  const next = following;
  t.after(() => next.close());
  assert.deepEqual((await next.get({ id: "a" }))?.fields, { shelf: "shut" });

  await jobs.control(job, "resume");
  assert.equal((await jobs.wait(job)).committed, 1);
  const text = async () =>
    (await next.find({ filter: [{ field: "id", op: "=", value: "a" }] })).hits[0]?.text?.trim();
  const seen: string[] = [];
  while ((await text().catch(() => undefined)) !== "new")
    seen.push(...(await shown(next).catch(() => [])));
  assert.deepEqual([seen, await shown(next), await shown(index)], [[], [], []]);
});
