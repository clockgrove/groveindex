import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { listCollections } from "../../src/collections.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("listing names the store when folder lookup fails", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = await tempDir("collections-access");
  t.after(() => cleanup(root));

  if (process.getuid?.() !== 0) {
    const parent = join(root, "closed");
    const dir = join(parent, "store");
    await mkdir(dir, { recursive: true });
    // Deny traversal so even stat of the store fails.
    await chmod(parent, 0);
    try {
      await assert.rejects(listCollections({ dir }), { code: "EACCES", path: dir });
    } finally {
      await chmod(parent, 0o700);
    }
  }

  const file = join(root, "file");
  await writeFile(file, "");
  const dir = join(file, "store");
  await assert.rejects(listCollections({ dir }), { code: "ENOTDIR", path: dir });
});
