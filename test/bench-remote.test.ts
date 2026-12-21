import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { BENCH_FIELDS } from "../bench/bench.ts";
import { ScriptedVision, writeCardTexts } from "../bench/card-text.ts";
import { buildFixtureManifest, fixtureSource } from "../bench/fixture.ts";
import { collectionDifferences, compareSearches, remoteRoundTrip } from "../bench/remote.ts";
import { openStore } from "../src/index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const script = join(import.meta.dirname, "../bench/remote.ts");

function run(env: Record<string, string>, ...args: string[]) {
  const clean = { ...process.env };
  for (const k of [
    "BENCH_REMOTE_BUCKET",
    "BENCH_REMOTE_ENDPOINT",
    "BENCH_REMOTE_REGION",
    "BENCH_REMOTE_PREFIX",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
  ]) {
    delete clean[k];
  }
  return spawnSync(process.execPath, [script, ...args], {
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
}

describe("bench remote round trip", () => {
  it("writes, rebuilds and reads back the fixture library through a file:// bucket", async () => {
    const dir = await tempDir("bucket");
    try {
      const r = run({ BENCH_REMOTE_BUCKET: pathToFileURL(dir).href }, "--fixture", "--keep");
      assert.equal(r.status, 0, r.stderr);
      const m = /(\d+) of (\d+) searches matched/.exec(r.stdout);
      assert.ok(m && m[1] === m[2] && Number(m[1]) > 20, r.stdout);
      assert.match(r.stdout, /\(kept\)/);
      assert.match(r.stdout, /^collections: library \(\d+ documents\)$/m);
      const [run1] = await readdir(join(dir, "groveindex-bench"));
      assert.ok(run1);
      assert.ok((await readdir(join(dir, "groveindex-bench", run1))).length > 0);
    } finally {
      await cleanup(dir);
    }
  });

  it("drops what it wrote under its prefix once compared, unless --keep", async () => {
    const dir = await tempDir("bucket");
    try {
      const r = run({ BENCH_REMOTE_BUCKET: pathToFileURL(dir).href }, "--fixture");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /\(dropped\)/);
      assert.deepEqual(await readdir(join(dir, "groveindex-bench")).catch(() => []), []);
    } finally {
      await cleanup(dir);
    }
  });

  it("writes under BENCH_REMOTE_PREFIX when it is set", async () => {
    const dir = await tempDir("bucket");
    try {
      const env = { BENCH_REMOTE_BUCKET: pathToFileURL(dir).href, BENCH_REMOTE_PREFIX: "ci/7-1" };
      const r = run(env, "--fixture", "--keep");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /remote prefix ci\/7-1 /);
      assert.ok((await readdir(join(dir, "ci", "7-1"))).length > 0);
      const bad = run({ ...env, BENCH_REMOTE_PREFIX: "../out" }, "--fixture");
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /BENCH_REMOTE_PREFIX/);
    } finally {
      await cleanup(dir);
    }
  });

  it("counts a search that throws on either side as a difference, even the same error", async () => {
    const answers = { find: async () => ({ hits: [{ id: "a" }, { id: "b" }] }) };
    const throws = {
      find: async () => {
        throw new Error("the embedder failed");
      },
    };
    const searches = [{ name: "words x", query: { words: "x", limit: 10 } }];
    const cast = (i: object) => i as Parameters<typeof compareSearches>[0];
    assert.deepEqual(await compareSearches(cast(answers), cast(answers), searches), []);
    assert.deepEqual(await compareSearches(cast(throws), cast(throws), searches), [
      "words x: local threw the embedder failed, remote threw the embedder failed",
    ]);
    assert.deepEqual(await compareSearches(cast(answers), cast(throws), searches), [
      "words x: local answered, remote threw the embedder failed",
    ]);
  });

  it("reports differences when the remote store no longer matches the local index", async () => {
    const dir = await tempDir("bucket");
    try {
      const embedder = new ScriptedEmbedder();
      const manifest = buildFixtureManifest();
      const source = fixtureSource();
      await writeCardTexts({ manifest, source, provider: new ScriptedVision() });
      const result = await remoteRoundTrip({
        manifest,
        source,
        embedder,
        target: { bucket: pathToFileURL(dir).href, env: {} },
        async afterWrite({ uri }) {
          const store = await openStore({ uri }, { embedder, fields: BENCH_FIELDS });
          const rows = await store.query({
            filter: [{ field: "category", op: "=", value: "tiles" }],
            limit: 100,
          });
          assert.ok(rows.length > 0);
          await store.remove(rows.map((h) => h.row.key));
          (store as { close?: () => void }).close?.();
        },
      });
      assert.ok(result.differences.length > 0);
      assert.deepEqual(
        result.collections.map((c) => c.name),
        ["library"],
      );
      assert.ok(result.differences.some((d) => d.startsWith("like ")));
    } finally {
      await cleanup(dir);
    }
  });

  it("names a missing, extra or miscounted collection in a listing", () => {
    const embedder = new ScriptedEmbedder();
    const space = { id: embedder.id, revision: embedder.revision, dimension: embedder.dimension };
    const info = (name: string, documents: number) => ({
      name,
      spaces: [space],
      documents,
      builtFrom: null,
    });
    assert.deepEqual(collectionDifferences([info("library", 5)], "library", 5, embedder), []);
    assert.equal(collectionDifferences([], "library", 5, embedder).length, 1);
    assert.equal(collectionDifferences([info("library", 4)], "library", 5, embedder).length, 1);
    assert.equal(
      collectionDifferences([info("library", 5), info("other", 1)], "library", 5, embedder).length,
      1,
    );
  });

  it("names a missing bucket variable", () => {
    const r = run({}, "--fixture");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /BENCH_REMOTE_BUCKET/);
  });

  it("names a missing endpoint before any network access", () => {
    const r = run({ BENCH_REMOTE_BUCKET: "some-bucket" }, "--fixture");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /BENCH_REMOTE_ENDPOINT/);
  });
});
