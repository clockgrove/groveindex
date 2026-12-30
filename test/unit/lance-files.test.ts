import assert from "node:assert/strict";
import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { filesOf } from "../../src/bucket-copy.ts";
import { manifestFiles } from "../../src/lance-files.ts";
import { answers, everyFeature } from "../helpers/copied-folder.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

// Runs on every LanceDB upgrade: the reader knows the manifest of the pinned version only.
test("a table that uses every feature is restored from its manifest's list alone", async (t) => {
  const [from, to] = [await tempDir("listed"), await tempDir("listed-copy")];
  cleanupLast(t, from, to);
  (await everyFeature(from)).close();
  await rm(join(from, "settings.lance"), { recursive: true });
  const folder = join(from, "documents.lance");
  // The newest manifest has the smallest name.
  const manifest = (await readdir(join(folder, "_versions"))).sort()[0]!;
  const { version, files } = manifestFiles(await readFile(join(folder, "_versions", manifest)));
  const kinds = new Set(files.map(({ path }) => path.split("/")[0]));
  assert.deepEqual([...kinds].sort(), ["_deletions", "_indices", "data"]);
  assert.ok(files.length < (await readdir(folder, { recursive: true })).length / 2);

  for (const { path } of [...files, { path: `_versions/${manifest}` }]) {
    await mkdir(dirname(join(to, "documents.lance", path)), { recursive: true });
    await copyFile(join(folder, path), join(to, "documents.lance", path));
  }
  const restored = await answers(to);
  assert.deepEqual(restored, await answers(from));
  assert.equal((restored as { version: number }).version, version);
  assert.equal((restored as { indexes: string[] }).indexes.length, 3);
  // It takes a write and upkeep, which reads every index.
  const table = await (await lancedb.connect(to)).openTable("documents");
  t.after(() => table.close());
  await table.add([{ id: "new", text: "one more", vec: Array(16).fill(0.5) }]);
  await table.optimize({ cleanupOlderThan: new Date() });
  assert.equal(await table.countRows("id = 'new'"), 1);
});

/** A manifest file with these fields: each a number, or bytes. */
function manifest(fields: [number, bigint | Uint8Array][]) {
  const number = (value: bigint) => {
    const bytes: number[] = [];
    for (; value > 127n; value >>= 7n) bytes.push(Number(value & 127n) | 128);
    return Buffer.from([...bytes, Number(value)]);
  };
  const message = Buffer.concat(
    fields.flatMap(([field, value]) =>
      typeof value === "bigint"
        ? [number(BigInt(field * 8)), number(value)]
        : [number(BigInt(field * 8 + 2)), number(BigInt(value.length)), value],
    ),
  );
  const head = Buffer.alloc(4);
  head.writeUInt32LE(message.length);
  return Buffer.concat([head, message, Buffer.alloc(12), Buffer.from("LANC")]);
}

test("a manifest with an unknown feature flag or an unknown field is refused", () => {
  const refused = { code: "index_format_unsupported" };
  assert.deepEqual(
    manifestFiles(
      manifest([
        [3, 4n],
        [9, 0b1011n],
        [10, 0b1111n],
      ]),
    ).version,
    4,
  );
  assert.throws(() => manifestFiles(manifest([[9, 1n << 6n]])), refused);
  assert.throws(() => manifestFiles(manifest([[10, 1n << 40n]])), refused);
  // A field of the manifest, of a fragment and of a data file that this reader does not know.
  assert.throws(() => manifestFiles(manifest([[22, Buffer.alloc(0)]])), refused);
  const fragment = (fields: Parameters<typeof manifest>[0]) => manifest(fields).subarray(4, -16);
  assert.throws(() => manifestFiles(manifest([[2, fragment([[11, Buffer.alloc(0)]])]])), refused);
  const outside = fragment([
    [
      2,
      fragment([
        [1, Buffer.from("a.lance")],
        [7, 1n],
      ]),
    ],
  ]);
  assert.throws(() => manifestFiles(manifest([[2, outside]])), refused);
  assert.throws(() => manifestFiles(Buffer.from("not a manifest at all")), refused);
});

test("the files of a copied table are taken by names that lie in the table's folder, and by no others", () => {
  const listing = (name: string) => {
    const file = manifest([[1, Buffer.from(name)]]).subarray(4, -16);
    return manifest([[2, manifest([[2, file]]).subarray(4, -16)]]);
  };
  const named = (name: string) => filesOf("notes.lance/_versions/1.manifest.a", listing(name));
  assert.deepEqual(
    named("0110-a.lance").map(({ path }) => path),
    ["notes.lance/data/0110-a.lance"],
  );
  for (const name of ["../../../out.txt", "..", "a/../../b", "a//b", "a\\..\\b", "c:out", ""])
    assert.throws(
      () => named(name),
      ({ code, message }) => code === "store_corrupt" && (!name || !message.includes(name)),
      name,
    );
});
