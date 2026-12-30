import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { keepFor, unnamed } from "../../src/bucket-copy.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a folder named with a slash at its end lists its files by their own names", async (t) => {
  const files = ["a.lance/data/1.lance", "gone.lance/data/2.lance"];
  const dir = await tempDir("kept-paths");
  cleanupLast(t, dir);
  for (const file of files) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), "rows");
  }
  const at = dir + sep;
  const tables = { wanted: new Map(), manifests: new Map() };
  const left = await unnamed(at, { tables: { a: "a.lance/_versions/1.manifest.x" } }, tables);
  assert.deepEqual(left, { folders: ["gone.lance"], files: ["a.lance/data/1.lance"] });
  await keepFor(at, join(dir, "part"), left);
  const db = new DatabaseSync(join(dir, "part"));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare("SELECT path FROM kept ORDER BY path")
      .all()
      .map(({ path }) => path),
    files,
  );
});
