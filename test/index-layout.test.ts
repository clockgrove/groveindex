import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { FOLDER_FORMAT_VERSION } from "../src/index-format.ts";
import { documentsTableName } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Fields } from "../src/store.ts";
import { cleanup, snapshot, tempDir } from "./helpers/fixture.ts";

const fields: Fields = { title: "string" };
const more: Fields = { ...fields, state: "string", tags: "strings", size: "number" };

/** Opens one index again and again. */
async function store(t: TestContext) {
  const dir = await tempDir("layout");
  t.after(() => cleanup(dir));
  const embedder = new ScriptedEmbedder();
  const open = async (declared: Fields, collection?: string) => {
    const index = await openIndex({
      backend: "local",
      dir,
      embedder,
      fields: declared,
      ...(collection && { collection }),
    });
    assert.ok(index instanceof LocalIndex);
    t.after(() => index.close());
    return index;
  };
  return { dir, embedder, open };
}

const ids = async (index: LocalIndex, filter: Parameters<LocalIndex["find"]>[0]["filter"]) =>
  (await index.find({ words: "kiln", mode: "keyword", filter })).hits.map((h) => h.id).sort();

test("an added field keeps every document", async (t) => {
  const { embedder, open } = await store(t);
  const first = await open(fields);
  await first.put({ id: "one", markdown: "The kiln was relit.", fields: { title: "One" } });
  await first.put({ id: "two", markdown: "A cold kiln." });

  const index = await open(more);
  const embed = t.mock.method(embedder, "embedTexts");
  // Before any write there is no column to read: no document has a value.
  assert.equal((await index.status()).documents, 2);
  assert.deepEqual((await index.get({ id: "one" }))?.fields, { title: "One" });
  assert.deepEqual(await ids(index, undefined), ["one", "two"]);
  assert.deepEqual(await ids(index, [{ field: "state", op: "=", value: "open" }]), []);
  assert.deepEqual(await ids(index, [{ field: "state", op: "!=", value: "open" }]), ["one", "two"]);
  assert.deepEqual(await ids(index, [{ field: "state", op: "in", value: ["open"] }]), []);
  assert.deepEqual(await ids(index, [{ field: "tags", op: "has", value: "red" }]), []);
  assert.deepEqual(await ids(index, [{ field: "size", op: ">=", value: 1 }]), []);

  await index.patch("one", { state: "open", tags: ["red"], size: 2 });
  assert.equal(embed.mock.callCount(), 0);
  await index.put({ id: "three", markdown: "A third kiln.", fields: { state: "shut" } });
  assert.deepEqual(await ids(index, [{ field: "state", op: "=", value: "open" }]), ["one"]);
  assert.deepEqual(await ids(index, [{ field: "tags", op: "has", value: "red" }]), ["one"]);
  assert.deepEqual(await ids(index, [{ field: "size", op: ">=", value: 1 }]), ["one"]);
  assert.deepEqual(await ids(index, [{ field: "state", op: "!=", value: "open" }]), [
    "three",
    "two",
  ]);
});

test("a field no longer declared is ignored until it is again", async (t) => {
  const { open } = await store(t);
  const first = await open(more);
  await first.put({ id: "one", markdown: "The kiln.", fields: { title: "One", state: "open" } });

  const fewer = await open(fields);
  assert.deepEqual((await fewer.get({ id: "one" }))?.fields, { title: "One" });
  await assert.rejects(ids(fewer, [{ field: "state", op: "=", value: "open" }]), {
    code: "invalid_input",
  });
  await fewer.put({ id: "two", markdown: "Another kiln.", fields: { title: "Two" } });
  await fewer.patch("two", { title: "Second" });

  const again = await open(more);
  assert.deepEqual((await again.get({ id: "one" }))?.fields, { title: "One", state: "open" });
  assert.deepEqual((await again.get({ id: "two" }))?.fields, { title: "Second" });
  assert.deepEqual(await ids(again, [{ field: "state", op: "=", value: "open" }]), ["one"]);
});

test("a field declared with another type is refused by name, and changes nothing", async (t) => {
  const { dir, open } = await store(t);
  await (await open(more)).put({ id: "one", markdown: "The kiln.", fields: { state: "open" } });
  const before = await snapshot(dir);
  const index = await open({ ...more, state: "number" });
  for (const act of [
    () => index.list(),
    () => index.get({ id: "one" }),
    () => index.find({ words: "kiln" }),
    () => index.put({ id: "two", markdown: "Another kiln." }),
    () => index.patch("one", { title: "Oven" }),
  ])
    await assert.rejects(
      act,
      { code: "invalid_input", message: /"state" is declared as number.*holds it as a string/ },
      act.toString(),
    );
  assert.deepEqual(await snapshot(dir), before);
});

test("collections of one store can declare different fields", async (t) => {
  const { open } = await store(t);
  await (await open(fields)).put({ id: "one", markdown: "The kiln." });
  const notes = await open(more, "notes");
  await notes.put({ id: "well", markdown: "The well is deep.", fields: { state: "open" } });
  assert.equal((await notes.status()).documents, 1);
  assert.equal((await (await open(fields)).status()).documents, 1);
});

test("an index of another format is refused, and never looks empty", async (t) => {
  const dir = await tempDir("layout-old");
  t.after(() => cleanup(dir));
  await promisify(execFile)("tar", ["-xzf", "test/fixtures/index/0.5.0.tgz", "-C", dir]);
  const before = await snapshot(dir);
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields });
  t.after(() => index.close());
  for (const act of [
    () => index.status(),
    () => index.find({ words: "kiln" }),
    () => index.put({ id: "well", markdown: "The well is deep." }),
  ])
    await assert.rejects(act, { code: "index_format_unsupported" }, act.toString());
  assert.deepEqual(await snapshot(dir), before);
});

test("a folder index that keeps a document in several tables is refused, and says why", async (t) => {
  const dir = await tempDir("layout-tables");
  t.after(() => cleanup(dir));
  await promisify(execFile)("tar", ["-xzf", "test/fixtures/index/format-2.tgz", "-C", dir]);
  const before = await snapshot(dir);
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields });
  t.after(() => index.close());
  for (const act of [
    () => index.status(),
    () => index.find({ words: "kiln" }),
    () => index.put({ id: "well", markdown: "The well is deep." }),
  ])
    await assert.rejects(
      act,
      {
        code: "index_format_unsupported",
        message: "The index is of format 2, and this version of GroveIndex reads format 5.",
      },
      act.toString(),
    );
  assert.deepEqual(await snapshot(dir), before);
});

test("the tables' names change only with the format version", () => {
  // These names are how every release finds an index. If this fails, an index written by an earlier
  // release would look empty: raise FOLDER_FORMAT_VERSION so that it is refused instead, then
  // update both.
  assert.equal(FOLDER_FORMAT_VERSION, 5);
  assert.equal(documentsTableName([new ScriptedEmbedder()]), "documents_scripted_1_0e822c894310");
});

test("embedders whose names begin alike have tables of their own, with short names", () => {
  const id = "bedrock/amazon.nova-2-multimodal-embeddings-v1:0";
  const names = [
    { id, revision: "d3072" },
    { id, revision: "d1024" },
    { id: `${id}-eu`, revision: "d3072" },
  ].map((embedder) => documentsTableName([embedder]));
  assert.equal(new Set(names).size, 3);
  for (const name of names) assert.match(name, /^documents_bedrock_amazon_nova_2_mu_[0-9a-f]{12}$/);
});

test("the longest folder path that Windows allows works, and a longer one is refused", async (t) => {
  const root = await tempDir("layout-long");
  t.after(() => cleanup(root));
  const embedder = Object.assign(new ScriptedEmbedder(), {
    id: "bedrock/amazon.nova-2-multimodal-embeddings-v1:0",
  });
  const open = (length: number) =>
    LocalIndex.open({
      dir: join(root, "a".repeat(length - root.length - 1)),
      embedder,
      fields,
      platform: { platform: "win32", arch: "x64" },
    });
  const index = await open(134);
  await index.put({ id: "one", markdown: "The kiln was relit.", fields: { title: "One" } });
  assert.deepEqual(await ids(index, undefined), ["one"]);
  await index.close();
  await assert.rejects(open(135), {
    code: "store_settings_invalid",
    details: { length: 135, limit: 134 },
  });
});
