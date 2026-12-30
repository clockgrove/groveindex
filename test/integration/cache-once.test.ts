import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { connect } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

async function folder(t: TestContext) {
  const dir = await tempDir("cache-once");
  cleanupLast(t, dir);
  return dir;
}

/** The keys of the vectors in the folder's cache, each as often as it is stored. */
async function keys(dir: string) {
  const db = await connect(dir);
  try {
    const cache = await db.openTable("vectors");
    const rows = await cache.query().select(["sha256", "view", "embedder"]).toArray();
    return rows.map((row) => `${row.sha256} ${row.view} ${row.embedder}`).sort();
  } finally {
    db.close();
  }
}
const eachOnce = (all: string[]) => assert.deepEqual(all, [...new Set(all)]);

test("a vector that the cache has is not written again, and another one takes its place", async (t) => {
  const dir = await folder(t);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  const vector = (sha256: string, n: number, view = "") => ({
    sha256,
    view,
    vec: Float32Array.of(n, Number.NaN),
  });
  await store.cacheVectors("/c/e", [vector("a", 1), vector("b", 1), vector("b", 2)]);
  const cache = (await store["table"]("vectors", "read"))!;
  const version = await cache.version();
  await store.cacheVectors("/c/e", [vector("a", 1), vector("b", 2)]);
  assert.equal(await cache.version(), version);

  // The same content of another view or embedder is another vector.
  await store.cacheVectors("/c/e", [vector("a", 3), vector("a", 4, "#v"), vector("c", 5)]);
  await store.cacheVectors("/c/f", [vector("a", 6)]);
  assert.deepEqual(await keys(dir), ["a  /c/e", "a  /c/f", "a #v /c/e", "b  /c/e", "c  /c/e"]);
  const held = await store.cachedVectors("/c/e", [
    { sha256: "a", view: "" },
    { sha256: "a", view: "#v" },
  ]);
  const first = Object.fromEntries(held.map(({ view, vec }) => [view, vec[0]]));
  assert.deepEqual(first, { "": 3, "#v": 4 });
});

test("two programs that save the same content at once store its vector once", {
  timeout: 120_000,
}, async (t) => {
  const dir = await folder(t);
  // The folder is there before both, and holds nothing of the content.
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  await store.cacheVectors("/default/other", [{ sha256: "a", view: "", vec: Float32Array.of(1) }]);
  store.close();
  const programs = ["one", "two"].map((id) => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../helpers/same-content.ts"), dir, id],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    t.after(() => child.kill("SIGKILL"));
    return { child, made: once(child.stdout, "data"), ended: once(child, "exit") };
  });
  // Neither found the vector in the cache.
  await Promise.all(programs.map(({ made }) => made));
  for (const { child } of programs) child.stdin.write("go\n");
  for (const { ended } of programs) assert.deepEqual(await ended, [0, null]);
  const stored = await keys(dir);
  assert.equal(stored.length, 2);
  eachOnce(stored);
});

test("a save that is made again after its program was killed stores no vector twice", {
  timeout: 120_000,
}, async (t) => {
  const dir = await folder(t);
  const saver = spawn(
    process.execPath,
    [join(import.meta.dirname, "../helpers/saver.ts"), dir, "job", "before"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  await once(saver, "exit");
  // The kill came after the write of the cache and before the commit.
  const left = await keys(dir);
  assert.equal(left.length, 2);

  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  (await index.jobs()).start();
  const ledger = (await store.ledger())!;
  await until(async () => !ledger.waiting().length);
  assert.equal((await index.list()).documents.length, 2);
  assert.deepEqual(await keys(dir), left);
});
