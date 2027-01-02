/** Check the real downloads and search dimensions without loading models or running searches. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type { Manifest } from "../bench/manifest.ts";
import { fetchImages } from "./pictures.ts";

const manifest: Manifest = JSON.parse(
  await readFile(new URL("../bench/manifest.json", import.meta.url), "utf8"),
);
const dir = process.argv[2] ?? (await mkdtemp(join(tmpdir(), "pictures-")));
try {
  const source = await fetchImages(manifest, dir);
  let count = 0;
  for (const image of manifest.images) {
    const { width, height, format } = await sharp(await source.bytes(image)).metadata();
    if (width !== image.width || height !== image.height || format === "svg")
      throw new Error(
        `${image.id}: got ${format} ${width}x${height}, expected raster ${image.width}x${image.height}`,
      );
    count++;
  }
  console.log(`Verified sha256 and search dimensions for ${count} pictures.`);
} finally {
  if (!process.argv[2]) await rm(dir, { recursive: true, force: true });
}
