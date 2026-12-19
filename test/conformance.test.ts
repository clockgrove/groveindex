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
      api = await import("groveindex");
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(calls, 0);
    for (const name of [
      "SearchIndex",
      "rrf",
      "rankAcross",
      "mergeByScore",
      "rankingQueries",
      "openStore",
      "storageOptions",
      "MemoryStore",
      "LanceStore",
      "ScriptedEmbedder",
      "parseWhere",
      "compileFilter",
      "findOutliers",
      "setupModel",
      "pinnedDownload",
      "loadSiglip2",
      "GroveIndexError",
      "assertSupportedPlatform",
      "refreshTree",
      "pendingWork",
      "treeKey",
    ]) {
      assert.equal(typeof api[name], "function", name);
    }
    assert.equal(typeof api.MODEL_MANIFEST, "object");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.exports["."], "./src/index.ts");
  });
});
