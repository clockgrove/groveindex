import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { FORMAT_VERSION } from "../src/index-format.ts";
import { rowsTableName } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Fields } from "../src/store.ts";
import { SURFACE_FIELDS } from "../src/surface.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, snapshot, tempDir } from "./helpers/fixture.ts";

const embedder = new ScriptedEmbedder();
const more: Fields = { ...SURFACE_FIELDS, added: "string" };

const isFieldChange = {
  code: "index_format_unsupported",
  message: /was indexed with other declared fields/,
};

/** A copy of the index that GroveIndex 0.5.0 wrote: two synced documents and a pushed one. */
async function stored(t: TestContext) {
  const dir = await tempDir("layout");
  t.after(() => cleanup(dir));
  await promisify(execFile)("tar", ["-xzf", "test/fixtures/index/0.5.0.tgz", "-C", dir]);
  return dir;
}

async function open(t: TestContext, dir: string, fields: Fields = SURFACE_FIELDS) {
  const index = await LocalIndex.open({ dir, embedder, fields });
  t.after(() => index.close());
  return index;
}

test("an index written by 0.5.0 opens with every document, and takes writes", async (t) => {
  const index = await open(t, await stored(t));
  assert.equal((await index.status()).documents, 3);
  assert.equal((await index.find({ words: "kiln", mode: "keyword" })).hits[0]?.id, "kiln");
  assert.equal((await index.find({ words: "lantern", mode: "keyword" })).hits[0]?.id, "harbour");
  await index.put({ id: "well", markdown: "The well is deep." });
  assert.equal((await index.list()).documents.length, 4);
});

test("the tables' names change only with the format version", () => {
  // These names are how every release finds an index. If this fails, an index written by an earlier
  // release would look empty. Move its tables on opening, raise FORMAT_VERSION so that earlier
  // releases refuse the result, keep an index of the last release as a fixture, then update both.
  assert.equal(FORMAT_VERSION, 1);
  assert.equal(rowsTableName([embedder], SURFACE_FIELDS), "rows_scripted_1_8a35c5401869");
});

test("other declared fields refuse reads and writes, and change nothing", async (t) => {
  const dir = await stored(t);
  const before = await snapshot(dir);
  const index = await open(t, dir, more);
  const sync = { origin: "folder", documents: [] };
  for (const act of [
    () => index.status(),
    () => index.list(),
    () => index.get({ id: "kiln" }),
    () => index.find({ words: "kiln" }),
    () => index.pending(sync),
    () => index.sync(sync),
    () => index.put({ id: "well", markdown: "The well is deep." }),
    () => index.patch("kiln", { title: "Oven" }),
    () => index.remove("kiln"),
  ])
    await assert.rejects(act, isFieldChange, act.toString());
  assert.deepEqual(await snapshot(dir), before);
});

test("a rebuild moves a collection to other declared fields", async (t) => {
  const index = await open(t, await stored(t), more);
  const text = "A red lantern hangs over the harbour gate.";
  const documents = [
    {
      id: "harbour",
      uri: "https://example.com/harbour",
      version: "1",
      text,
      fields: { title: "Harbour", added: "yes" },
      content: { sha256: "a".repeat(64), views: [] },
    },
  ];
  // A caller sends no content at first: the index answers what it needs, then takes it.
  const listed = documents.map(({ content: _content, ...document }) => document);
  const first = await index.sync({ origin: "folder", documents: listed, rebuild: true });
  assert.deepEqual(first.needed, ["harbour"]);
  await index.sync({ origin: "folder", documents });
  assert.deepEqual(
    (await index.list()).documents.map((d) => d.fields.added),
    ["yes"],
  );
  await index.put({ id: "well", markdown: "The well is deep." });
  assert.equal((await index.status()).documents, 2);
});

test("another collection in the store is not held to the first one's fields", async (t) => {
  const dir = await stored(t);
  const index = await LocalIndex.open({ dir, embedder, fields: more, collection: "notes" });
  t.after(() => index.close());
  await index.put({ id: "well", markdown: "The well is deep." });
  assert.equal((await index.status()).documents, 1);
  assert.equal((await (await open(t, dir)).status()).documents, 3);
});

test("a store in a bucket refuses other declared fields too", async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const dir = await tempDir("layout-bucket");
  t.after(() => cleanup(dir));
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
  });
  const at = async (fields: Fields) => {
    const index = await openIndex({ backend: "local", dir, store, embedder, fields });
    assert.ok(index instanceof LocalIndex);
    t.after(() => index.close());
    return index;
  };
  const first = await at({ title: "string" });
  await first.put({ id: "kiln", markdown: "The kiln was relit." });
  await first.leasedStore?.releaseLease();
  const other = await at({ title: "string", added: "string" });
  await assert.rejects(other.find({ words: "kiln" }), isFieldChange);
  await assert.rejects(other.put({ id: "well", markdown: "The well is deep." }), isFieldChange);
  assert.equal((await (await at({ title: "string" })).status()).documents, 1);
});
