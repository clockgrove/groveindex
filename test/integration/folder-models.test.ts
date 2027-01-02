import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { closeIndex, indexFolder, openSurfaceIndex } from "../../src/surface.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";

for (const via of ["CLI", "MCP", "library"]) {
  test(`${via} reports missing SigLIP before folder conversion`, async (t) => {
    const folder = await tempDir("missing-model");
    cleanupLast(t, folder);
    const models = join(folder, ".models");
    const state = join(folder, ".state");
    const note = join(folder, "note.md");
    await writeFile(note, "lantern");
    await utimes(note, 1, 2);
    // A fixed dimension avoids probing the endpoint and leaves only the lazy image model.
    const textEndpoint = { baseUrl: "http://localhost:1", model: "test", dimension: 2 };
    const flags = [
      "--folder",
      folder,
      "--models",
      models,
      "--state",
      state,
      "--text-url",
      textEndpoint.baseUrl,
      "--text-model",
      textEndpoint.model,
      "--text-dimension",
      "2",
    ];
    const expected = {
      code: "model_missing",
      hint: "Run `gidx setup`, or call setupModel({ modelsDir }) from @clockgrove/groveindex.",
      details: { piece: "siglip2" },
    };
    if (via === "library") {
      const index = await openSurfaceIndex({ folder, models, state, textEndpoint });
      t.after(() => closeIndex(index));
      await assert.rejects(indexFolder(index, folder, { state }), (error) => {
        assert.ok(error instanceof Error);
        assert.partialDeepStrictEqual({ ...error }, expected);
        return true;
      });
    } else if (via === "CLI") {
      const result = await gidx(["index", "--json", ...flags]);
      assert.equal(result.code, 1);
      assert.partialDeepStrictEqual(JSON.parse(result.stderr).error, expected);
    } else {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["src/cli.ts", "mcp", "--no-shared", ...flags],
          env: process.env as Record<string, string>,
          stderr: "ignore",
        }),
      );
      t.after(() => client.close());
      const result = await client.callTool({ name: "index", arguments: {} });
      assert.equal(result.isError, true);
      const [message] = result.content as { text: string }[];
      assert.partialDeepStrictEqual(JSON.parse(message!.text).error, expected);
    }
    assert.equal((await stat(note)).atimeMs, 1000);
    assert.equal(existsSync(join(state, "conversions")), false);
  });
}
