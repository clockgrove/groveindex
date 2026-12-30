import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Table } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

const timeout = 300_000;

async function program(t: TestContext) {
  const dir = await tempDir("beside");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const fields = { kind: "string" as const };
  const store = await LanceStore.open(dir, { embedders: [embedder], fields });
  const index = await LocalIndex.open({ store, embedder, fields, dir });
  t.after(() => index.close());
  return { dir, index, store, ledger: await store.ledger(true) };
}

const note = (id: string, kind = "note") => ({
  id,
  markdown: `${id} is a note about a lantern`,
  fields: { kind },
});

/** A sync request that lists these documents. */
const listing = (...ids: string[]) => ({
  documents: ids.map((id) => {
    const text = `${id} is a page about a harbour`;
    const sha256 = sha256Hex(text);
    const views = [{ kind: "text" as const, view: "main", sha256, text }];
    return { id, uri: `doc:${id}`, version: "1", content: { sha256, views } };
  }),
});

/** Halts the next table write that has a row of `id`, until `go` is called. */
function halted(store: LanceStore, id: string) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const replacePaths = store.replacePaths.bind(store);
  store.replacePaths = async (tree, paths, rows) => {
    if (paths.includes(id)) {
      store.replacePaths = replacePaths;
      reached.resolve();
      await gate.promise;
    }
    return replacePaths(tree, paths, rows);
  };
  return { reached: reached.promise, go: gate.resolve };
}

test("a change that comes while the first save of a document is written finds that document", {
  timeout,
}, async (t) => {
  const { dir, index, store, ledger } = await program(t);
  const jobs = await index.jobs();
  await index.put(note("other"));
  /** Asks for `change` while the save of `id` is in its table write, and answers with its result. */
  const beside = async <T>(
    id: string,
    save: () => Promise<unknown>,
    change: () => Promise<T>,
    before?: () => Promise<void>,
  ) => {
    const write = halted(store, id);
    const saved = save();
    await write.reached;
    await before?.();
    const last = ledger.last();
    const changed = change();
    // It is in the ledger, or waits for the write to end.
    for (let i = 0; i < 40 && ledger.last() === last; i++) await sleep(10);
    write.go();
    const [, result] = await Promise.all([saved, changed]);
    return result;
  };
  const gone = async (id: string) => assert.equal(await index.get({ id }), null, id);

  const one = await beside(
    "by-id",
    () => index.put(note("by-id")),
    () => index.remove("by-id"),
  );
  assert.deepEqual([one.removed, one.queued], [1, 0]);
  await gone("by-id");

  await beside(
    "by-filter",
    () => index.put(note("by-filter", "draft")),
    () => index.remove({ filter: [{ field: "kind", op: "=", value: "draft" }] }),
  );
  await gone("by-filter");

  // The second save takes the first one's place in the ledger, not in the index.
  await beside(
    "twice",
    () => index.put(note("twice")),
    async () => {
      const again = index.put({ ...note("twice"), markdown: "another lantern" });
      const last = ledger.last();
      while (ledger.last() === last) await sleep(1);
      await Promise.all([again, index.remove("twice")]);
    },
  );
  await gone("twice");

  await beside(
    "patched",
    () => index.put(note("patched")),
    () => index.patch(["patched"], { kind: "letter" }),
  );
  assert.equal((await index.get({ id: "patched" }))?.fields.kind, "letter");

  const run = async (request: Promise<unknown>) =>
    jobs.wait(((await request) as { job: string }).job);
  await beside(
    "listed",
    () => run(jobs.sync(listing("listed", "stays"))),
    () => run(jobs.sync(listing("stays"))),
  );
  await gone("listed");
  assert.ok(await index.get({ id: "stays" }));

  await beside(
    "cancelled",
    () => run(jobs.submit({ documents: [note("cancelled")], runId: "r" })),
    async () => {
      const { job } = ledger.waiting().find(({ id }) => id === "cancelled")!;
      await jobs.control(job, "cancel");
      await index.remove("cancelled");
    },
  );
  await gone("cancelled");

  // A program that ends before its second save is made: nothing in the ledger names the first.
  const another = async () => {
    const embedder = new ScriptedEmbedder();
    const fields = { kind: "string" as const };
    const store = await LanceStore.open(dir, { embedders: [embedder], fields });
    return LocalIndex.open({ store, embedder, fields, dir });
  };
  for (const [id, selector] of [
    ["given-up", "given-up"],
    ["given-up-too", { all: true }],
  ] as const)
    await beside(
      id,
      () => index.put(note(id)),
      async () => assert.ok((await index.remove(selector)).removed >= 1),
      async () => {
        const first = ledger.last();
        const other = await another();
        const given = assert.rejects(other.put({ ...note(id), markdown: `${id} again` }));
        while (ledger.last() === first) await sleep(1);
        await other.close();
        await given;
        assert.equal(ledger.waiting().length, 0);
      },
    ).then(() => gone(id));
});

test("an erasure says nothing of a removal whose rows are still there", { timeout }, async (t) => {
  const { dir, index, store } = await program(t);
  const word = "zebrafishpassphrase";
  await index.put([note("old"), note("b"), { id: "a", markdown: `the secret is ${word}` }]);
  await store.optimize();
  await index.remove("old");

  // The removal of `a` stops between its record in the ledger and its table write.
  const inner = store as unknown as {
    layout: { rowsName: string };
    table(name: string, mode: string): Promise<Table>;
  };
  const table = await inner.table(inner.layout.rowsName, "read");
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const remove = table.delete.bind(table);
  table.delete = async (where) => {
    if (where.includes("'a'")) {
      reached.resolve();
      await gate.promise;
    }
    return remove(where);
  };
  const removed = index.remove("a");
  await reached.promise;
  // The erasure asks for the step that still holds the table write.
  const alone = store["alone"].bind(store);
  const trying = Promise.withResolvers<void>();
  store["alone"] = (...args) => {
    trying.resolve();
    return alone(...args);
  };
  const erased = store.erase({ removed: true });
  await Promise.race([erased, trying.promise]);
  gate.resolve();
  await Promise.all([removed, erased]);

  assert.equal((await store.erase({ now: true })).complete, true);
  for (const file of await readdir(dir, { recursive: true, withFileTypes: true }))
    if (file.isFile())
      assert.ok(!(await readFile(join(file.parentPath, file.name))).includes(word), file.name);
});

test("an id that is no text is refused, and nothing of its document stays", async (t) => {
  const { dir, index, ledger } = await program(t);
  const jobs = await index.jobs();
  for (const odd of [note("half\ud83d"), note("nul\0")]) {
    await assert.rejects(index.put(odd), { code: "invalid_input" });
    await assert.rejects(jobs.submit({ documents: [odd] }), { code: "invalid_input" });
    await assert.rejects(jobs.sync(listing(odd.id)), { code: "invalid_input" });
  }
  // Neither does a file stay of a request that the ledger refuses.
  t.mock.method(ledger, "queue", () => assert.fail("refused"));
  await assert.rejects(index.put(note("a")), /refused/);
  await assert.rejects(jobs.submit({ documents: [note("a")] }), /refused/);
  assert.deepEqual(await readdir(join(dir, "queue")), []);
});

test("a name that a search filters by holds no NUL character", async (t) => {
  const dir = await tempDir("nul");
  const open = (collection: string) =>
    LocalIndex.open({
      dir,
      collection,
      fields: { edition: "version" },
      embedder: new ScriptedEmbedder(),
    });
  await assert.rejects(open("nul\0"), { code: "invalid_input" });
  const index = await open("notes");
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const jobs = await index.jobs();
  const [doc] = listing("a").documents;
  const views = doc!.content.views.map((view) => ({ ...view, view: "nul\0" }));
  const named = { documents: [{ ...doc!, content: { ...doc!.content, views } }] };
  await assert.rejects(index.sync(named), { code: "invalid_input" });
  await assert.rejects(jobs.sync(named), { code: "invalid_input" });
  await index.put({ id: "b", markdown: "a page", fields: { edition: "2" } });
  const fields = { edition: "nul\0" };
  await assert.rejects(index.put({ id: "b", markdown: "a page", fields }), {
    code: "invalid_input",
  });
  await assert.rejects(index.patch("b", fields), { code: "invalid_input" });
});
