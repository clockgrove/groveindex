import assert from "node:assert/strict";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore } from "../src/lance-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function sizeOf(dir: string): Promise<number> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const sizes = files
    .filter((f) => f.isFile())
    .map((f) => lstat(join(f.parentPath, f.name)).then((s) => s.size));
  return (await Promise.all(sizes)).reduce((a, b) => a + b, 0);
}

const DIMENSION = 256;
let made = 0;
const vectors = (n: number) =>
  Array.from({ length: n }, () => ({
    sha256: `sha${made++}`,
    view: "",
    vec: Float32Array.from({ length: DIMENSION }, Math.random),
  }));

test("many small writes use disk in proportion to the vectors they store", async (t) => {
  const dir = await tempDir("disk");
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(async () => {
    store.close();
    await cleanup(dir);
  });
  for (let i = 0; i < 100; i++) await store.cacheVectors("e", vectors(40));
  const table = join(dir, "vectors.lance");
  const data = 4_000 * DIMENSION * 4;
  const built = await sizeOf(table);
  assert.ok(built < 5 * data, `${built} bytes for ${data} of vectors`);

  // A stored vector is found whether or not the index covers it yet.
  const found = await store.cachedVectors("e", [
    { sha256: "sha0", view: "" },
    { sha256: `sha${made - 1}`, view: "" },
  ]);
  assert.equal(found.length, 2);
});

test("a small write leaves a large table's data in place", async (t) => {
  const dir = await tempDir("disk-large");
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  const db = await connect(dir);
  t.after(async () => {
    db.close();
    store.close();
    await cleanup(dir);
  });
  for (let i = 0; i < 5; i++) await store.cacheVectors("e", vectors(4_000));
  await store.optimize();
  const data = join(dir, "vectors.lance", "data");
  const before = await sizeOf(data);
  for (let i = 0; i < 5; i++) {
    await store.cacheVectors("e", vectors(2));
    await store.optimize();
  }
  const grown = (await sizeOf(data)) - before;
  assert.ok(grown < before / 2, `${grown} bytes on top of ${before}`);
});
