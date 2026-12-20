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
      "RemoteIndex",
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
    assert.equal(pkg.dependencies["@clockgrove/groveindex-store"], "workspace:*");
  });

  it("leaves the store API to @clockgrove/groveindex-store", async () => {
    const root: Record<string, unknown> = await import("groveindex");
    const store: Record<string, unknown> = await import("@clockgrove/groveindex-store");
    for (const name of [
      "openBlobStore",
      "StoreRegistry",
      "StoreError",
      "isStoreError",
      "fileAdapter",
      "httpsAdapter",
      "runStoreSuite",
      "withStoreFaults",
      "STORE_ERROR_KINDS",
      "STORE_OPERATIONS",
    ]) {
      assert.equal(name in root, false, name);
      assert.notEqual(store[name], undefined, name);
    }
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
