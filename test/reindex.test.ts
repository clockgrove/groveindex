import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { LanceStore, TableLayout } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

const next = { id: "next", revision: "1", dimension: 4 };

/** Fills the table beside with what it lacks, each part with the same vector. */
async function fill(store: LanceStore, layout: TableLayout) {
  const { lacking } = await store.differences(layout.rowsName);
  const documents = await Promise.all(
    lacking.map(async (of) => ({
      of,
      records: (await store.rowsOf(of.tree, [of.path])).map((row) =>
        row._row === "part"
          ? { ...row, [layout.spaces[0]!.column]: Float32Array.of(1, 0, 0, 0) }
          : row,
      ),
    })),
  );
  const held = await store.hold();
  await store.putBeside(layout, documents);
  await held.release();
}

async function holds(dir: string, table: string, word: string) {
  const files = await readdir(join(dir, `${table}.lance`), {
    recursive: true,
    withFileTypes: true,
  });
  for (const file of files)
    if (file.isFile() && (await readFile(join(file.parentPath, file.name))).includes(word))
      return true;
  return false;
}

test("the tables of a reindex keep their documents, and a removal takes its own from both", async (t) => {
  const dir = await tempDir("reindex");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder(4);
  const before = await LocalIndex.open({ dir, embedder, fields: {} });
  t.after(() => before.close());
  await before.put(
    ["heron", "zebrafish", "walrus"].map((id) => ({
      id,
      uri: `x:${id}`,
      markdown: `a ${id} here`,
    })),
  );
  const store = before.lanceStore!;
  const layout = store.layoutOf([next]);
  await store.markBeside(layout);
  await fill(store, layout);
  await before.remove(["zebrafish"]);
  assert.deepEqual(await before.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await store.differences(layout.rowsName), { total: 2, lacking: [], over: [] });
  assert.equal(await holds(dir, layout.rowsName, "zebrafish"), false);

  const held = await store.hold();
  await store.switchTo(layout, [next]);
  await held.release();
  const [old] = await store.aside();
  const after = await LocalIndex.open({
    dir,
    embedder: Object.assign(new ScriptedEmbedder(4), { id: "next" }) as never,
    fields: {},
  });
  t.after(() => after.close());
  assert.equal((await after.list()).documents.length, 2);
  await after.remove(["walrus"]);
  assert.deepEqual(await after.finishRemoval({ now: true }), { complete: true });
  const now = after.lanceStore!;
  assert.deepEqual(await now.differences(old!), { total: 1, lacking: [], over: [] });
  assert.equal(await holds(dir, old!, "walrus"), false);

  const last = await now.hold();
  await now.dropBeside();
  await last.release();
  assert.equal(existsSync(join(dir, `${old}.lance`)), false);
  assert.deepEqual(await after.finishRemoval({ now: true }), { complete: true });
});
