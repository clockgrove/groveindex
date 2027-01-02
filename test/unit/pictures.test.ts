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

it("renders shaped SVG labels and distinguishes regular and bold glyphs", async (t) => {
  const manifest: Manifest = JSON.parse(
    await readFile(new URL("../../bench/manifest.json", import.meta.url), "utf8"),
  );
  // Each system smooths edges its own way, so the pixels differ. The size and the ink do not.
  for (const [label, weight, width, ink] of [
    ["മലയാളം", 400, 168, 1643],
    ["తెలుగు", 400, 107, 1017],
    ["العربية", 400, 96, 803],
    ["ഹൈഡ്രജന്‍", 400, 239, 2163],
    ["పాలు కూర్పు", 400, 192, 1706],
    ["DOCX", 400, 104, 947],
    ["DOCX", 700, 108, 1471],
  ] as const) {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="80"><text x="10" y="56" font-size="40" font-family="sans-serif" font-weight="${weight}">${label}</text></svg>`,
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
    const { data, info } = await sharp(await source.bytes(image))
      .extractChannel("alpha")
      .raw()
      .toBuffer({ resolveWithObject: true });
    const columns = [...data.keys()].filter((at) => data[at]! > 127).map((at) => at % info.width);
    const drawn = Math.max(...columns) - Math.min(...columns);
    const inked = data.reduce((sum, alpha) => sum + alpha, 0) / 255;
    assert.ok(Math.abs(drawn - width) <= 2, `${label} is ${drawn} wide, not ${width}`);
    assert.ok(Math.abs(inked / ink - 1) < 0.03, `${label} has ${inked} of ink, not ${ink}`);
  }
});
