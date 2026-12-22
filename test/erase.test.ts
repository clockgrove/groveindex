import assert from "node:assert/strict";
import { readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connect } from "@lancedb/lancedb";
import { main } from "../src/cli.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const HOUR = 60 * 60_000;

async function library(t: TestContext, documents: Record<string, string>) {
  const folder = await tempDir("erase");
  const state = await tempDir("erase-state");
  t.after(() => cleanup(folder, state));
  for (const [name, text] of Object.entries(documents)) await writeFile(join(folder, name), text);
  const gidx = async (at: string, ...args: string[]) => {
    let out = "";
    let err = "";
    const common = ["--folder", at, "--embedder", "scripted", "--state", state, "--json"];
    const io = { stdout: (s: string) => (out += s), stderr: (s: string) => (err += s) };
    assert.equal(await main([...common, ...args], io), 0, err);
    return JSON.parse(out);
  };
  return { folder, state, gidx };
}

/** The files under these folders that hold any of the words. */
async function holding(words: string[], ...folders: string[]) {
  const found: string[] = [];
  for (const folder of folders) {
    for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(entry.parentPath, entry.name));
      if (words.some((word) => bytes.includes(word)))
        found.push(join(entry.parentPath, entry.name));
    }
  }
  return found;
}

/** Makes every file look as if it was written an hour ago. */
const age = (...folders: string[]) => backdate(HOUR, ...folders);

async function backdate(ms: number, ...folders: string[]) {
  const then = new Date(Date.now() - ms);
  for (const folder of folders) {
    for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) await utimes(join(entry.parentPath, entry.name), then, then);
    }
  }
}

const notes = Object.fromEntries(
  Array.from({ length: 40 }, (_, i) => [`n${i}.md`, `ordinary note ${i} about bridges`]),
);
const SECRET = { "secret.md": "zebrafish passphrase" };

test("a rebuild leaves no text of a deleted file on disk", async (t) => {
  const { folder, state, gidx } = await library(t, { ...notes, ...SECRET });
  await gidx(folder, "index");
  const index = join(folder, ".gidx");
  assert.ok((await holding(["zebrafish"], index)).length > 0);
  assert.ok((await holding(["zebrafish"], state)).length > 0);
  await rm(join(folder, "secret.md"));
  await gidx(folder, "index", "--rebuild");
  assert.deepEqual(await holding(["zebrafish"], index, state), []);
  assert.equal((await gidx(folder, "find", "bridges")).hits.length > 0, true);
});

test("indexing rewrites the files that held a deleted file, and drops its conversion", async (t) => {
  const { folder, state, gidx } = await library(t, { ...notes, ...SECRET });
  await gidx(folder, "index");
  await age(state);
  await rm(join(folder, "secret.md"));
  await gidx(folder, "index");
  assert.deepEqual(await holding(["zebrafish"], state), []);

  // Only a replaced version, kept for reads that still use it, holds the text now.
  const index = join(folder, ".gidx");
  const rows = (await readdir(index)).find((name) => name.startsWith("rows_"))!;
  const db = await connect(index);
  const table = await db.openTable(rows.slice(0, -6));
  await table.optimize({ cleanupOlderThan: new Date(Date.now() + 1_000), deleteUnverified: true });
  assert.equal(await table.countRows("id = 'secret.md'"), 0);
  db.close();
  assert.deepEqual(await holding(["zebrafish"], join(index, rows)), []);
  assert.equal((await gidx(folder, "find", "bridges")).hits.length > 0, true);
});

test("an edited file's old conversion goes, and one that another folder uses stays", async (t) => {
  const { folder, state, gidx } = await library(t, { ...notes, ...SECRET });
  const other = await tempDir("erase-other");
  t.after(() => cleanup(other));
  await writeFile(join(other, "copy.md"), SECRET["secret.md"]);
  await gidx(folder, "index");
  await gidx(other, "index");
  await age(state);
  await writeFile(join(folder, "secret.md"), "a plain replacement");
  await gidx(folder, "index");
  assert.equal((await holding(["zebrafish"], state)).length, 1);
  await writeFile(join(other, "copy.md"), "another plain replacement");
  await gidx(other, "index");
  assert.deepEqual(await holding(["zebrafish"], state), []);
});

test("a folder found empty keeps its conversions until a rebuild", async (t) => {
  const { folder, state, gidx } = await library(t, SECRET);
  await gidx(folder, "index");
  await age(state);
  await rm(join(folder, "secret.md"));
  await gidx(folder, "index");
  assert.equal((await holding(["zebrafish"], state)).length, 1);
  await gidx(folder, "index", "--rebuild");
  assert.deepEqual(await holding(["zebrafish"], state, join(folder, ".gidx")), []);
  await writeFile(join(folder, "new.md"), "a new bridge");
  await gidx(folder, "index");
  assert.equal((await gidx(folder, "find", "bridge")).hits[0].id, "new.md");
});

test("later runs that change nothing finish removing deleted and edited text", async (t) => {
  const { folder, gidx } = await library(t, { ...notes, ...SECRET, "draft.md": "xylophone draft" });
  const index = join(folder, ".gidx");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await gidx(folder, "index");
  await rm(join(folder, "secret.md"));
  await writeFile(join(folder, "draft.md"), "a plain replacement");
  await gidx(folder, "index");
  for (let run = 0; run < 2; run++) {
    t.mock.timers.tick(HOUR);
    await gidx(folder, "index");
  }
  assert.deepEqual(await holding(["zebrafish", "xylophone"], index), []);

  // Then there is nothing left to do, so a run writes no new version.
  const versions = async () =>
    (await readdir(index, { recursive: true }))
      .filter((name) => /^(rows|sources)_.*_versions./.test(name))
      .sort();
  t.mock.timers.tick(HOUR);
  await gidx(folder, "index");
  const settled = await versions();
  t.mock.timers.tick(HOUR);
  await gidx(folder, "index");
  assert.deepEqual(await versions(), settled);
  assert.equal((await gidx(folder, "find", "bridges")).hits.length > 0, true);
});

test("the conversions of a missing folder go 30 days after it is first found missing", async (t) => {
  const { folder, state, gidx } = await library(t, notes);
  const other = await tempDir("erase-gone");
  const away = `${other}-away`;
  t.after(() => cleanup(other, away));
  await writeFile(join(other, "secret.md"), SECRET["secret.md"]);
  await gidx(folder, "index");
  await gidx(other, "index");
  const kept = async (days: number) => {
    await backdate(days * 24 * HOUR, state);
    await gidx(folder, "index");
    return (await holding(["zebrafish"], state)).length;
  };

  // Its record is a year old, but the folder has only just gone.
  await rename(other, away);
  assert.equal(await kept(365), 1);
  assert.equal(await kept(29), 1);
  // Coming back starts the 30 days again.
  await rename(away, other);
  assert.equal(await kept(31), 1);
  await rename(other, away);
  assert.equal(await kept(31), 1);
  assert.equal(await kept(31), 0);
});
