import { build } from "../../src/cli.ts";
import { readSettings } from "../../src/serve-settings.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveCli } from "../helpers/serve.ts";

test("server status reports the image and its bundled models independently of the active embedder", async (t) => {
  const dir = await tempDir("text-status");
  cleanupLast(t, dir);
  const url = await serveCli(t, ["--index", dir], { GROVEINDEX_VARIANT: "text" });
  assert.deepEqual((await new GroveIndexClient({ url, key: bearer }).status()).server, {
    image: "text",
    localModels: ["bekko-embedding-v1-a25m", "ms-marco-MiniLM-L-6-v2"],
  });
});

test("only text defaults to bundled reranking and an explicit choice wins", () => {
  for (const [variant, choice, expected] of [
    ["text", "", "bundled"],
    ["text", "none", "none"],
    ["full", "", "none"],
  ] as const) {
    const program = build({ stdout: () => {}, stderr: () => {} });
    const serve = program.commands.find((c) => c.name() === "serve")!;
    readSettings(serve, { GROVEINDEX_VARIANT: variant, GROVEINDEX_RERANKER: choice });
    assert.equal(program.getOptionValue("reranker"), expected);
  }
});

test("text image rejects a second hosted space that would displace Bekko", () => {
  for (const reranker of ["", "none"]) {
    const program = build({ stdout: () => {}, stderr: () => {} });
    const serve = program.commands.find((c) => c.name() === "serve")!;
    assert.throws(
      () =>
        readSettings(serve, {
          GROVEINDEX_VARIANT: "text",
          GROVEINDEX_SPACE: "direct/openai/text-embedding-3-small",
          GROVEINDEX_RERANKER: reranker,
        }),
      {
        code: "invalid_input",
        message: /Bekko.*GROVEINDEX_SPACE.*GROVEINDEX_EMBEDDER/,
      },
    );
  }
});

test("text image leaves bundled reranking off during hosted migration", () => {
  const program = build({ stdout: () => {}, stderr: () => {} });
  const serve = program.commands.find((c) => c.name() === "serve")!;
  readSettings(serve, {
    GROVEINDEX_VARIANT: "text",
    GROVEINDEX_NEXT_EMBEDDER: "direct/openai/text-embedding-3-small",
  });
  assert.equal(program.getOptionValue("reranker"), "none");
});
