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
    const picture = sharp(await source.bytes(image));
    const { width, height, format } = await picture.metadata();
    assert.notEqual(format, "svg", image.id);
    assert.deepEqual([width, height], [image.width, image.height], image.id);
    if (image.id === "cm-b3b7b40ac0") {
      // White space between the Malayalam hydrogen label and its connector.
      const gap = await picture
        .extract({ left: 149, top: 181, width: 3, height: 25 })
        .raw()
        .toBuffer();
      assert.ok(
        gap.every((v) => v === 255),
        image.id,
      );
    }
    if (image.id === "cm-d98edf122b") {
      // The two Telugu title words span both sides of the centre with a gap.
      const title = await picture
        .extract({ left: 190, top: 10, width: 160, height: 45 })
        .greyscale()
        .raw()
        .toBuffer();
      const ink = (x: number) => title.some((v, i) => i % 160 === x - 190 && v < 80);
      assert.deepEqual([ink(205), ink(263), ink(334)], [true, false, true], image.id);
    }
    if (image.id === "cm-7c3e956317") {
      // Sample the wide base and the space beside the tip of two auto-start-reverse markers.
      const pixels = await picture.greyscale().raw().toBuffer();
      const dark = (x: number, y: number) => pixels[y * image.width + x]! < 100;
      assert.deepEqual([dark(323, 426), dark(318, 426)], [true, false], "left return arrow");
      assert.deepEqual([dark(176, 106), dark(176, 110)], [true, false], "down arrow");
    }
    count++;
  }
  t.diagnostic(`Verified sha256 and search dimensions for ${count} pictures.`);
});
