import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

const found = async (index: LocalIndex) =>
  (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();

test("a folder's table without its first version is none, and with rows it is damaged", async (t) => {
  const dir = await tempDir("half-made");
  cleanupLast(t, dir);
  const open = async () => {
    const options = { dir, collection: "notes", fields: {}, embedder: new ScriptedEmbedder() };
    const index = await LocalIndex.open(options);
    t.after(() => index.close());
    return index;
  };
  await (await open()).put({ id: "a", markdown: "A lantern." });
  // What a kill, or a read in that moment, finds of a table that is being made.
  const folder = join(dir, "vectors.lance");
  await rm(folder, { recursive: true, force: true });
  await mkdir(join(folder, "_versions"), { recursive: true });
  const next = await open();
  assert.deepEqual(await found(next), ["a"]);
  const { job } = await next.submit({ documents: [{ id: "b", markdown: "Another lantern." }] });
  await until(async () => (await next.job(job)).outcome === "committed");
  assert.deepEqual(await found(next), ["a", "b"]);

  const rows = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  for (const file of await readdir(join(dir, rows, "_versions")))
    await rm(join(dir, rows, "_versions", file));
  await assert.rejects(found(await open()), { code: "store_corrupt" });
  // The same without its rows: the folder has had this table, and no reset dropped it.
  await rm(join(dir, rows, "data"), { recursive: true });
  await assert.rejects(found(await open()), { code: "store_corrupt" });
});
