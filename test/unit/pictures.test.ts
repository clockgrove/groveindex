import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import sharp from "sharp";
import { fetchImages } from "../../bench/fetch.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import type { Manifest } from "../../bench/manifest.ts";

it("pins an SVG before rendering and names the picture if the original changes", async (t) => {
  const dir = await tempDir("pictures");
  const changedDir = await tempDir("changed");
  t.after(() => cleanup(dir, changedDir));
  const manifest: Manifest = JSON.parse(
    await readFile(new URL("../../bench/manifest.json", import.meta.url), "utf8"),
  );
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100" height="80" fill="red"/></svg>',
  );
  const image = {
    ...manifest.images[0]!,
    url: `data:image/svg+xml;base64,${svg.toString("base64")}`,
    sha256: createHash("sha256").update(svg).digest("hex"),
    width: 500,
    height: 400,
  };
  const source = await fetchImages({ images: [image] }, dir);
  assert.deepEqual(await readFile(join(dir, `${image.id}.bin`)), svg);
  const { format, width, height } = await sharp(await source.bytes(image)).metadata();
  assert.deepEqual({ format, width, height }, { format: "png", width: 500, height: 400 });
  const changed = {
    ...image,
    url: "data:image/svg+xml," + encodeURIComponent(svg.toString().replace("red", "blue")),
  };
  await assert.rejects(fetchImages({ images: [changed] }, changedDir), {
    message: `${image.id}: sha256 does not match`,
  });
});

it("renders SVG labels with the pinned Malayalam, Telugu and Arabic glyphs", async (t) => {
  const manifest: Manifest = JSON.parse(
    await readFile(new URL("../../bench/manifest.json", import.meta.url), "utf8"),
  );
  for (const [label, pixels] of [
    ["മലയാളം", "e47924fee8509529b529ab2d26639bd51e349b7d4b2678599143e4bc74c03679"],
    ["తెలుగు", "786a7ba11e3270c1b848e57f2a7fe1f15be84ba44cb0eeebb9d31008b430e760"],
    ["العربية", "2359862b14f20bfb9eb67b2aac06aab17c355f3472ca935afbe5458ba2e9dfdb"],
  ] as const) {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="80"><text x="10" y="56" font-size="40" font-family="sans-serif">${label}</text></svg>`,
    );
    const image = {
      ...manifest.images[0]!,
      url: `data:image/svg+xml;base64,${svg.toString("base64")}`,
      sha256: createHash("sha256").update(svg).digest("hex"),
      width: 500,
      height: 80,
    };
    const dir = await tempDir("labels");
    t.after(() => cleanup(dir));
    const source = await fetchImages({ images: [image] }, dir);
    const raw = await sharp(await source.bytes(image))
      .raw()
      .toBuffer();
    assert.equal(createHash("sha256").update(raw).digest("hex"), pixels, label);
  }
});
