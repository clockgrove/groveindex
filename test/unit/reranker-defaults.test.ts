import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../../src/cli.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("other defaults leave find, serve and library indexes without a reranker", async () => {
  const program = build({ stdout() {}, stderr() {} });
  for (const name of ["find", "serve"])
    assert.equal(
      program.commands.find((c) => c.name() === name)!.optsWithGlobals().reranker,
      "none",
    );
  const folder = await tempDir("reranker-defaults");
  try {
    const hosted = hostedEmbedder({
      route: "jina",
      vendor: "jina",
      model: "jina-embeddings-v4",
      retention: "provider-terms",
      key: { keyEnv: "K" },
      env: { K: "k" },
    });
    for (const embedder of ["scripted", hosted] as const) {
      const index = await openSurfaceIndex({
        folder,
        models: folder,
        embedder,
        collection: typeof embedder === "string" ? "local" : "hosted",
      });
      try {
        assert.equal((await index.status()).reranker, undefined);
      } finally {
        await closeIndex(index);
      }
    }
  } finally {
    await cleanup(folder);
  }
});
