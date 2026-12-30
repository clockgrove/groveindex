import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

const email = [
  "From: a@example.com",
  "Subject: Parts order",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "",
  "Please confirm the order.",
  "--b",
  'Content-Type: text/csv; name="parts.csv"',
  'Content-Disposition: attachment; filename="parts.csv"',
  "",
  "part,note",
  "windmill,zirconium",
  "--b--",
  "",
].join("\r\n");

async function setup() {
  const root = await tempDir("reindex-folder");
  const state = await tempDir("reindex-state");
  const dir = await tempDir("reindex-index");
  dirs.push(root, state, dir);
  await writeFile(join(root, "order.eml"), email);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    store: new MemoryStore(),
  });
  locals.push(index);
  const versions = async () =>
    (await folderSource(root, { stateDir: state }).list()).map((d) => d.version);
  const run = () => syncSource(index, folderSource(root, { stateDir: state }));
  const found = async () =>
    (await index.find({ words: "windmill zirconium", mode: "keyword" })).hits.map((h) => h.id);
  return { state, run, found, versions };
}

describe("an email's attachments after an index made before they were searched", () => {
  it("indexes a new email once and writes nothing the second time", async () => {
    const { run, found } = await setup();
    assert.ok((await run()).written >= 1);
    assert.deepEqual(await found(), ["order.eml"]);
    assert.equal((await run()).written, 0);
  });

  it("reads an email recorded with the old warning again, once", async () => {
    const { state, run, found, versions } = await setup();
    await run();
    const before = await versions();
    const folders = join(state, "conversions", "folders");
    const [name] = await readdir(folders);
    const file = join(folders, name as string);
    const ledger = JSON.parse(await readFile(file, "utf8"));
    ledger.files["order.eml"].warnings = [
      { code: "attachments_not_indexed", message: "The text of 1 attachment is not indexed." },
    ];
    await writeFile(file, JSON.stringify(ledger));
    const marked = await versions();
    assert.notDeepEqual(marked, before);
    assert.match(marked[0] as string, /:attachments$/);
    await run();
    assert.deepEqual(await found(), ["order.eml"]);
    assert.deepEqual(await versions(), marked);
    assert.equal((await run()).written, 0);
    const after = JSON.parse(await readFile(file, "utf8"));
    assert.equal(after.files["order.eml"].reindex, true);
    assert.deepEqual(after.files["order.eml"].warnings, []);
  });
});
