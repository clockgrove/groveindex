import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { bearer } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { serveCli } from "./helpers/serve.ts";

test("server status reports the image and its bundled models independently of the active embedder", async (t) => {
  const dir = await tempDir("text-status");
  cleanupLast(t, dir);
  const url = await serveCli(t, ["--index", dir], { GROVEINDEX_VARIANT: "text" });
  assert.deepEqual((await new GroveIndexClient({ url, key: bearer }).status()).server, {
    image: "text",
    localModels: ["bekko-embedding-v1-a25m", "ms-marco-MiniLM-L-6-v2"],
  });
});
