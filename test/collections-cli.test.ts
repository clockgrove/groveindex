import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { main } from "../src/cli.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function gidx(args: string[]): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  });
  return { code, stdout, stderr };
}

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

  test("lists the collections of a file:// store as JSON, sorted by name", async () => {
    const url = pathToFileURL(join(folder, ".gidx")).href;
    const r = await gidx(["collections", "--store", url, "--json"]);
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
    const r = await gidx(["collections", "--store", join(folder, ".gidx")]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    assert.match(
      lines[0] ?? "",
      /^lamps {2}1 documents {2}spaces scripted@1(, \S+@\d+)* {2}builtFrom/,
    );
    assert.match(lines[1] ?? "", /^zebras /);
  });

  test("lists the folder's own index without --store", async () => {
    const r = await gidx(["collections", "--folder", folder, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).collections.length, 2);
  });

  test("an empty store lists nothing", async () => {
    const plain = await gidx(["collections", "--store", empty]);
    assert.equal(plain.stdout, "no collections\n");
    const asJson = await gidx(["collections", "--store", empty, "--json"]);
    assert.deepEqual(JSON.parse(asJson.stdout), { collections: [] });
  });

  test("a store URL that cannot be opened fails with store_settings_invalid", async () => {
    const scheme = await gidx(["collections", "--store", "gs://b/x", "--json"]);
    assert.equal(scheme.code, 1);
    assert.equal(errorCode(scheme), "store_settings_invalid");
    const unset = await gidx([
      "collections",
      "--store",
      "s3://b/x",
      "--store-credential",
      "accessKeyId=GIDX_UNSET_VAR",
      "--store-credential",
      "secretAccessKey=GIDX_UNSET_VAR",
      "--json",
    ]);
    assert.equal(unset.code, 1);
    assert.equal(errorCode(unset), "store_settings_invalid");
  });

  test("refuses flags that do not fit together", async () => {
    for (const args of [
      ["--store-region", "auto"],
      ["--store", empty, "--remote", "http://127.0.0.1:1"],
      ["--store", "s3://b/x", "--store-credential", "nofield"],
    ]) {
      const r = await gidx(["collections", ...args, "--json"]);
      assert.equal(r.code, 1);
      assert.equal(errorCode(r), "invalid_input", args.join(" "));
    }
  });
});
