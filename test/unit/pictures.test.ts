import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import sharp from "sharp";
import { fetchImages } from "../../scripts/pictures.ts";
import { tempDir } from "../helpers/fixture.ts";
import type { Manifest } from "../../bench/manifest.ts";

it("pins an SVG before rendering and names the picture if the original changes", async () => {
  const dir = await tempDir("pictures");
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
  await assert.rejects(fetchImages({ images: [changed] }, await tempDir("changed")), {
    message: `${image.id}: sha256 does not match`,
  });
});
