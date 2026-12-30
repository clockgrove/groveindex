import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { imageInventory } from "../../src/image-inventory.ts";

test("text copies only Bekko and MiniLM from the normalized layers and reports its inventory", () => {
  const file = readFileSync("deploy/image/Dockerfile", "utf8").replaceAll("\r", "");
  const stage = (name: string) =>
    file.split(`FROM server AS ${name}\n`)[1]!.split("\nFROM ")[0]!.trim();
  const names = ["bekko-embedding-v1-a25m", "ms-marco-MiniLM-L-6-v2"];
  assert.deepEqual(stage("text").split("\n"), [
    ...names.map((n) => `COPY --link --from=textmodels --chown=10001:10001 /layers/${n}/ /`),
    "ENV GROVEINDEX_VARIANT=text",
  ]);
  for (const image of ["full", "slim", "text"]) {
    const folders = Array.from(stage(image).matchAll(/\/layers\/([^/]+)\//g), (m) => m[1])
      .filter((n) => n !== "browsers")
      .sort();
    assert.deepEqual(imageInventory(image), { image, localModels: folders });
  }
});
