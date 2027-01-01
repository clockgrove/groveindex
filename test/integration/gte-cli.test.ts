import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";

test("local find names the optional GTE setup command for missing files", async (t) => {
  const dir = await tempDir("gte");
  t.after(() => cleanup(dir));
  const result = await gidx([
    "find",
    "Paris",
    "--index",
    dir,
    "--models",
    dir,
    "--device",
    "cpu",
    "--embedder",
    "scripted",
    "--reranker",
    "gte-reranker-modernbert-base",
  ]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /gidx setup --reranker gte-reranker-modernbert-base --device cpu/);
});

test("GTE-only setup rejects other setup choices before installation", async (t) => {
  const dir = await tempDir("gte");
  t.after(() => cleanup(dir));
  for (const flags of [
    ["--speech", "whisper-large-v3-turbo"],
    ["--cuda"],
    ["--channel", "chrome"],
    ["--connect", "ws://localhost:3000/"],
    ["--cdp", "http://localhost:9222"],
  ]) {
    const result = await gidx([
      "setup",
      "--models",
      dir,
      "--reranker",
      "gte-reranker-modernbert-base",
      ...flags,
    ]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Run gidx setup separately/);
  }
});
