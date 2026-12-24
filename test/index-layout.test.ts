import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { FOLDER_FORMAT_VERSION, FORMAT_VERSION } from "../src/index-format.ts";
import { documentsTableName, rowsTableName } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Fields } from "../src/store.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, snapshot, tempDir } from "./helpers/fixture.ts";

const fields: Fields = { title: "string" };
const more: Fields = { ...fields, state: "string", tags: "strings", size: "number" };

/** Opens one index again and again, in a folder or a bucket. */
async function store(t: TestContext, where: "folder" | "bucket") {
  const dir = await tempDir("layout");
  t.after(() => cleanup(dir));
  const embedder = new ScriptedEmbedder();
  let remote: ReturnType<typeof withServerHttp> | undefined;
  if (where === "bucket") {
    const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
    remote = withServerHttp({
      uri: `s3://${bucket}/index`,
      options: { endpoint, region },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    });
  }
  let last: LocalIndex | undefined;
  const open = async (declared: Fields, collection?: string) => {
    await last?.leasedStore?.releaseLease();
    const index = await openIndex({
      backend: "local",
      dir,
      embedder,
      fields: declared,
      ...(remote && { store: remote }),
      ...(collection && { collection }),
    });
    assert.ok(index instanceof LocalIndex);
    t.after(() => index.close());
    last = index;
    return index;
  };
  return { dir, embedder, open };
}

const ids = async (index: LocalIndex, filter: Parameters<LocalIndex["find"]>[0]["filter"]) =>
  (await index.find({ words: "kiln", mode: "keyword", filter })).hits.map((h) => h.id).sort();

for (const where of ["folder", "bucket"] as const) {
  test(`an added field keeps every document, in a ${where}`, async (t) => {
    const { embedder, open } = await store(t, where);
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
    assert.deepEqual(await ids(index, [{ field: "state", op: "!=", value: "open" }]), [
      "one",
      "two",
    ]);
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

  test(`a field no longer declared is ignored until it is again, in a ${where}`, async (t) => {
    const { open } = await store(t, where);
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
}

test("a field declared with another type is refused by name, and changes nothing", async (t) => {
  const { dir, open } = await store(t, "folder");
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
  const { open } = await store(t, "folder");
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
        message: "The index is of format 2, and this version of GroveIndex reads format 4.",
      },
      act.toString(),
    );
  assert.deepEqual(await snapshot(dir), before);
});

test("the tables' names change only with the format version", () => {
  // These names are how every release finds an index. If this fails, an index written by an earlier
  // release would look empty: raise FORMAT_VERSION so that it is refused instead, then update both.
  assert.equal(FORMAT_VERSION, 2);
  assert.equal(rowsTableName([new ScriptedEmbedder()]), "rows_scripted_1_1ad2943aa3eb");
  // The same for an index in a folder.
  assert.equal(FOLDER_FORMAT_VERSION, 4);
  assert.equal(documentsTableName([new ScriptedEmbedder()]), "documents_scripted_1_0e822c894310");
});
