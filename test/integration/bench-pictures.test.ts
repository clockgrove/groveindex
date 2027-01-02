import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import sharp from "sharp";
import type { Manifest } from "../../bench/manifest.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const manifest: Manifest = JSON.parse(
  await readFile(new URL("../../bench/manifest.json", import.meta.url), "utf8"),
);

it("pins only Commons originals", () => {
  assert.ok(manifest.images.length > 0);
  for (const image of manifest.images) {
    const url = new URL(image.url);
    assert.equal(url.origin, "https://upload.wikimedia.org");
    assert.doesNotMatch(url.pathname, /\/thumb\//);
  }
});

it("checks every Commons original and its search dimensions", async (t) => {
  // Keep the full library download on GitHub and out of scheduled test runs.
  if (process.env.GITHUB_WORKFLOW !== "CI" || process.env.GITHUB_EVENT_NAME === "schedule") {
    t.skip("Live downloads run in GitHub CI on changes and manual dispatch");
    return;
  }
  const { fetchImages } = await import("../../bench/fetch.ts");
  const dir = await tempDir("pictures");
  t.after(() => cleanup(dir));
  const source = await fetchImages(manifest, dir);
  let count = 0;
  for (const image of manifest.images) {
    const { width, height, format } = await sharp(await source.bytes(image)).metadata();
    assert.notEqual(format, "svg", image.id);
    assert.deepEqual([width, height], [image.width, image.height], image.id);
    count++;
  }
  t.diagnostic(`Verified sha256 and search dimensions for ${count} pictures.`);
});
