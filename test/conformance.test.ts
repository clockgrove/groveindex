import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const intelMac = process.platform === "darwin" && process.arch === "x64";

describe("package root", () => {
  it("imports without a network call and exports the public API", { skip: intelMac }, async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      throw new Error("no network on import");
    }) as typeof fetch;
    let api: Record<string, unknown>;
    try {
      api = await import("@clockgrove/groveindex");
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(calls, 0);
    for (const name of [
      "openIndex",
      "LocalIndex",
      "GroveIndexClient",
      "startServer",
      "findAcross",
      "syncSource",
      "pendingSource",
      "fuseHits",
      "toBase64",
      "fromBase64",
      "MemoryStore",
      "openStore",
      "ScriptedEmbedder",
      "loadSiglip2",
      "loadClap",
      "loadWhisper",
      "setupModel",
      "pinnedDownload",
      "GroveIndexError",
      "checkFields",
      "sha256Hex",
    ]) {
      assert.equal(typeof api[name], "function", name);
    }
    assert.equal(typeof api.RRF_K, "number");
    assert.equal(typeof api.MODEL_MANIFEST, "object");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.exports["."], "./src/index.ts");
  });

  it("keeps store internals and the write lock out of the package root", async () => {
    const api: Record<string, unknown> = await import("@clockgrove/groveindex");
    for (const name of [
      "SearchIndex",
      "LanceStore",
      "compileFilter",
      "storageOptions",
      "acquireWriteLock",
      "tryAcquireWriteLock",
      "WriteLock",
      "lockHeldByOther",
      "refreshTree",
      "pendingWork",
      "rrf",
      "rankAcross",
      "treeKey",
      "rowsTableName",
    ]) {
      assert.equal(name in api, false, name);
    }
  });
});
