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
  for (const [label, weight, pixels] of [
    ["മലയാളം", 400, "8681919436aa2635356eb78907ed10476358d1aa5f02c114764beb6e192366c5"],
    ["తెలుగు", 400, "dee044363342931f8736c96ace4d8dfa3247bc8dedd85750db32c592832ebe35"],
    ["العربية", 400, "c4aab81d25fc45dca802a90836001ca5d4f571d19d68c2ea55a40894e6b8b8d3"],
    ["ഹൈഡ്രജന്‍", 400, "2af7fe6c2d199960bf3af3542888ef512611737a7d2fca67acc766717097b71a"],
    ["పాలు కూర్పు", 400, "b32fbdaa8e1b288573df482016e02822849d6db919394e7a69ba95e5d95e9b1c"],
    ["DOCX", 400, "31e0a4115123e4803d95a00ffcab1dbbe78b767b7c4b67328d80b9e12117f2f1"],
    ["DOCX", 700, "09a01d499eaf3c7e459720e952bd4275353187875f0f5c7c4522f9db5ea324f0"],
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
    const raw = await sharp(await source.bytes(image))
      .raw()
      .toBuffer();
    assert.equal(createHash("sha256").update(raw).digest("hex"), pixels, label);
  }
});
