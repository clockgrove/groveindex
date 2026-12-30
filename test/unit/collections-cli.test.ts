import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { gidx, type Run } from "../helpers/gidx.ts";

const errorCode = (r: Run): string => JSON.parse(r.stderr).error.code;

describe("gidx collections", () => {
  let folder: string;
  let empty: string;

  before(async () => {
    folder = await tempDir("collections-cli");
    empty = await tempDir("collections-cli-empty");
    await mkdir(join(folder, "docs"), { recursive: true });
    await writeFile(join(folder, "docs", "a.txt"), "red lantern on a porch");
    for (const collection of ["zebras", "lamps"]) {
      const r = await gidx([
        "index",
        "--folder",
        folder,
        "--embedder",
        "scripted",
        "--collection",
        collection,
      ]);
      assert.equal(r.code, 0, r.stderr);
    }
  });

  after(async () => {
    await cleanup(folder);
    await cleanup(empty);
  });

  test("lists the collections of an index as JSON, sorted by name", async () => {
    const r = await gidx(["collections", "--index", join(folder, ".gidx"), "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const { collections } = JSON.parse(r.stdout);
    assert.deepEqual(
      collections.map((c: { name: string }) => c.name),
      ["lamps", "zebras"],
    );
    assert.equal(collections[0].spaces[0].id, "scripted");
    assert.equal(typeof collections[0].documents, "number");
  });

  test("prints one line per collection", async () => {
    const r = await gidx(["collections", "--index", join(folder, ".gidx")]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    assert.match(
      lines[0] ?? "",
      /^lamps {2}1 documents {2}spaces scripted@1(, \S+@\d+)* {2}builtFrom/,
    );
    assert.match(lines[1] ?? "", /^zebras /);
  });

  test("lists the folder's own index without --index", async () => {
    const r = await gidx(["collections", "--folder", folder, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).collections.length, 2);
  });

  test("an empty folder lists nothing", async () => {
    const plain = await gidx(["collections", "--index", empty]);
    assert.equal(plain.stdout, "no collections\n");
    const asJson = await gidx(["collections", "--index", empty, "--json"]);
    assert.deepEqual(JSON.parse(asJson.stdout), { collections: [] });
  });

  test("refuses an --index that is no path", async () => {
    for (const index of ["s3://b/x", pathToFileURL(empty).href]) {
      const r = await gidx(["collections", "--index", index, "--json"]);
      assert.equal(r.code, 1);
      assert.equal(errorCode(r), "invalid_input", index);
    }
  });
});
