import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connect } from "@lancedb/lancedb";
import { DOCUMENTS } from "../../src/lance-store/layout.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function fixture(t: TestContext) {
  const root = await tempDir("first-index");
  t.after(() => cleanup(root));
  const folder = join(root, "notes");
  await mkdir(folder);
  const file = join(folder, "note.md");
  await writeFile(file, "test\n");
  const index = () =>
    spawnSync(process.execPath, ["src/cli.ts", "index", folder, "--embedder", "scripted"], {
      cwd: join(import.meta.dirname, "../.."),
      encoding: "utf8",
      env: { ...process.env, XDG_CACHE_HOME: join(root, "cache") },
    });
  return { folder, file, index };
}

test("first index prints the result with empty stderr", async (t) => {
  const { index } = await fixture(t);
  const { status, stdout, stderr } = index();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^indexed: 1 written, 0 removed,/);
  assert.equal(stderr, "");
});

test("index reports a damaged LanceDB vector table", async (t) => {
  const { folder, file, index } = await fixture(t);
  const first = index();
  assert.equal(first.status, 0, first.stderr);
  const versions = join(folder, ".gidx", "vectors.lance", "_versions");
  for (const name of await readdir(versions)) {
    if (name.endsWith(".manifest")) await writeFile(join(versions, name), "bad");
  }
  await writeFile(file, "changed\n");
  const { status, stderr } = index();
  assert.equal(status, 1);
  assert.match(stderr, /^error store_corrupt: The index is damaged/m);
});

test("a large first index builds the vector index with empty stderr", async (t) => {
  const { folder, index } = await fixture(t);
  // Each section makes a part. Repeated vectors leave clusters empty during training.
  const note = "## Section\n\nRepeated text.\n\n".repeat(400);
  for (let i = 0; i < 32; i++) await writeFile(join(folder, `${i}.md`), note);
  const { status, stdout, stderr } = index();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^indexed: 33 written, 0 removed,/);
  assert.equal(stderr, "");

  const db = await connect(join(folder, ".gidx"));
  try {
    const name = (await db.tableNames()).find((n) => n.startsWith(DOCUMENTS));
    assert.ok(name);
    const table = await db.openTable(name);
    try {
      const indices = await table.listIndices();
      assert.ok(indices.some((i) => i.columns.some((c) => c.startsWith("vec_"))));
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
});
