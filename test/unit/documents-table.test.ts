import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { documentsTableName, LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Row } from "../../src/store.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

const embedder = new ScriptedEmbedder();
const record = { id: embedder.id, revision: embedder.revision, dimension: embedder.dimension };
const LONG = Array.from({ length: 30 }, (_, i) => `## Part ${i}\n\nThe heron of part ${i}.`).join(
  "\n\n",
);

test("a save in a folder is one commit on its documents table", async (t) => {
  const dir = await tempDir("one-commit");
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store });
  const db = await connect(dir);
  t.after(async () => {
    await db.close();
    await index.close();
    await cleanup(dir);
  });
  await index.put({ id: "one", markdown: LONG });
  const table = await db.openTable(documentsTableName([embedder]));
  t.after(() => table.close());
  // Upkeep follows a save and commits by itself, so it is left out of the count.
  t.mock.method(store, "optimize", async () => {});
  t.mock.method(store, "erase", async () => ({ complete: true }));
  const commits = async (save: () => Promise<unknown>) => {
    const before = await table.checkoutLatest().then(() => table.version());
    await save();
    await table.checkoutLatest();
    return (await table.version()) - before;
  };
  const parts = (id: string) => table.countRows(`_row = 'part' AND id = '${id}'`);

  assert.equal(await commits(() => index.put({ id: "two", markdown: LONG })), 1, "a new document");
  const long = await parts("one");
  assert.ok(long > 1);
  assert.equal(await commits(() => index.put({ id: "one", markdown: "The kiln." })), 1, "replaced");
  assert.ok((await parts("one")) < long, "the parts it no longer has went with the same commit");
  assert.equal(await commits(() => index.remove("two")), 1, "removed");
  assert.equal(await table.countRows("id = 'two' OR path = 'two'"), 0);

  assert.deepEqual(
    (await index.find({ words: "kiln" })).hits.map((hit) => hit.id),
    ["one"],
  );
  assert.equal((await index.status()).documents, 1);
  // The document, its embedders and its parts are rows of the one table.
  assert.equal(await table.countRows("_row = 'document'"), 1);
  assert.equal(await table.countRows("_row = 'embedders'"), 1);
  const tables = (await readdir(dir)).filter((name) => name.endsWith(".lance"));
  assert.deepEqual(
    tables.filter((name) => /^(rows|sources|built|embedders)/.test(name)),
    [],
  );
  const key = (await table.schema()).fields.find((field) => field.name === "key");
  assert.ok(
    [...(key?.metadata.keys() ?? [])].some((name) => name.includes("unenforced-primary-key")),
  );
});

test("a save that fails part way changes nothing, and what a store records is read back", async (t) => {
  const dir = await tempDir("all-or-nothing");
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  t.after(() => store.close());
  cleanupLast(t, dir);
  const part = (path: string, view: string): Row => ({
    key: `t:${path}#${view}`,
    tree: "t",
    id: path,
    uri: path,
    path,
    sha256: path,
    view,
    viewKind: "text",
    text: `${path} ${view}`,
    fields: {},
    vectors: {},
  });
  const source = (path: string, origin = "o") => ({
    tree: "t",
    path,
    origin,
    version: "1",
    sha256: path,
    meta: "",
  });
  await store.batch(async () => {
    await store.replacePaths("t", ["a"], [part("a", "1"), part("a", "2")]);
    await store.putSources([source("a")]);
    await store.recordEmbedders([record]);
    await store.recordBuiltFrom("t", { head: "h1", at: "then" });
  });
  await assert.rejects(
    store.batch(async () => {
      await store.clearBuiltFrom("t");
      await store.replacePaths("t", ["a"], [part("a", "3")]);
      await store.putSources([source("b", "other")]);
      throw new Error("stop");
    }),
    /stop/,
  );
  const keys = async () => (await store.query({ limit: 10 })).map(({ row }) => row.key);
  assert.deepEqual(await keys(), ["t:a#1", "t:a#2"]);
  assert.deepEqual(await store.sources("t"), [source("a")]);
  assert.deepEqual(await store.builtFrom("t"), { head: "h1", at: "then" });
  assert.deepEqual(await store.embedders(), [record]);
  assert.equal(await store.hasOthers("t", "o"), false);
  assert.deepEqual(await store.collections(), [
    { name: "t", documents: 1, builtFrom: { head: "h1", at: "then" } },
  ]);

  // Within one save, what is taken out after it was put in is not written.
  await store.batch(async () => {
    await store.upsert([part("b", "1")]);
    await store.putSources([source("b", "other")]);
    await store.removePaths("t", ["b"]);
    await store.replacePaths("t", ["a"], [part("a", "3")]);
  });
  assert.deepEqual(await keys(), ["t:a#3"]);
  assert.equal(await store.hasOthers("t", "o"), true);
  const names: string[] = [];
  for await (const page of store.names([])) names.push(...page.map((name) => name.key));
  assert.deepEqual(names, ["t:a#3"]);

  // Another set of embedders has a table of its own, and the folder's record is the newest.
  const wider = { id: "wider", revision: "1", dimension: 4 };
  const other = await LanceStore.open(dir, { embedders: [wider], fields: {} });
  t.after(() => other.close());
  assert.deepEqual(await other.embedders(), [record]);
  await other.recordEmbedders([wider]);
  assert.deepEqual(await store.embedders(), [wider]);
  assert.equal(await other.heldByAnotherLayout("t"), true);
});

test("the first sync of a folder writes its embedders in the commit of its first documents", async (t) => {
  const dir = await tempDir("first-sync");
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const source = {
    head: async () => "h",
    list: async () => [{ id: "a", path: "a", uri: "doc://a", version: "1", text: "x", fields: {} }],
    load: async () => ({ bytes: Buffer.from("The heron."), views: [] }),
  };
  const index = await LocalIndex.open({ dir, embedder, fields: {}, store, source });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  let saving = false;
  const batch = store.batch.bind(store);
  store.batch = async (work) => {
    await batch(async (recovered) => {
      saving = true;
      await work(recovered).finally(() => {
        saving = false;
      });
    });
  };
  const recorded: boolean[] = [];
  const record = store.recordEmbedders.bind(store);
  store.recordEmbedders = async (records) => {
    recorded.push(saving && (await store.sources(index.collection)).length === 0);
    await record(records);
  };
  await index.find({ words: "heron" });
  assert.deepEqual(recorded, [true]);
  assert.equal((await store.embedders()).length, 1);
});
