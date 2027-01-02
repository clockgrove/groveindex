import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupLast, git, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";

test("Git ignores a new .gidx and an older index at its next write", async (t) => {
  const folder = await tempDir("index-ignore");
  cleanupLast(t, folder);
  git(folder, "init", "--quiet");
  const own = join(folder, ".gitignore");
  await writeFile(own, "*.tmp\n");
  for (const words of ["first", "second"]) {
    if (words === "second") await unlink(join(folder, ".gidx", ".gitignore"));
    await writeFile(join(folder, "note.md"), words);
    const result = await gidx([
      "index",
      folder,
      "--embedder",
      "scripted",
      "--state",
      join(folder, ".git", "state"),
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /indexed: 1 written/);
    assert.equal(await readFile(own, "utf8"), "*.tmp\n");
    assert.equal(git(folder, "status", "--porcelain"), "?? .gitignore\n?? note.md\n");
  }
});
