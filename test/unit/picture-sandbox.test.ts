import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RawImage } from "@huggingface/transformers";
import sharp from "sharp";
import { flattenRgba } from "../../src/flatten.ts";
import { type Fit, scaledPicture } from "../../src/picture.ts";
import { pictureAside } from "../../src/picture-sandbox.ts";
import { serverScope } from "../../src/sandbox.ts";

const fit: Fit = { width: 224, height: 224, resample: "bilinear" };

/** A picture with an edge, noise and, with an alpha channel, a slope of transparency. */
function drawn(width: number, height: number, channels: 1 | 2 | 3 | 4) {
  const data = Buffer.alloc(width * height * channels);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 9) * 17) % 256;
  return sharp(data, { raw: { width, height, channels } });
}

test("a picture is scaled as the model's own library scales it", async () => {
  for (const [name, bytes] of Object.entries({
    png: await drawn(611, 402, 3).png().toBuffer(),
    clear: await drawn(300, 517, 4).png().toBuffer(),
    grey: await drawn(320, 240, 1).toColourspace("b-w").png().toBuffer(),
    jpeg: await drawn(800, 333, 3).jpeg().withMetadata({ orientation: 6 }).toBuffer(),
    webp: await drawn(500, 500, 4).webp().toBuffer(),
    small: await drawn(20, 31, 3).png().toBuffer(),
  })) {
    const raw = await RawImage.fromBlob(new Blob([new Uint8Array(bytes)]));
    const flat =
      raw.channels === 4
        ? new RawImage(
            new Uint8ClampedArray(flattenRgba(raw.width, raw.height, raw.data as Uint8Array).data),
            raw.width,
            raw.height,
            3,
          )
        : raw.rgb();
    const theirs = await flat.resize(224, 224, { resample: 2 });
    const ours = await scaledPicture(bytes, fit);
    assert.deepEqual([ours.width, ours.height], [theirs.width, theirs.height], name);
    assert.ok(Buffer.from(ours.data).equals(Buffer.from(theirs.data)), name);
  }
});

test("a server's pictures are decoded in the sandbox, and it goes on meanwhile", {
  // Where no sandbox can start, a server decodes them itself.
  skip: process.env.GROVEINDEX_TEST_SANDBOX !== "1" && "needs a machine where a sandbox can start",
  timeout: 240_000,
}, async () => {
  const side = 9_900;
  const background = { r: 200, g: 10, b: 40, alpha: 0.5 };
  const large = await sharp({ create: { width: side, height: side, channels: 4, background } })
    .png()
    .toBuffer();
  const before = process.memoryUsage().rss;
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 10);
  try {
    await serverScope(async () => {
      for (let i = 0; i < 16; i++) {
        const { data } = await pictureAside(large, fit);
        assert.equal(data.length, 224 * 224 * 3);
      }
    });
    await sleep(20);
  } finally {
    clearInterval(beat);
  }
  // Decoded here, each takes 400 MB and holds up everything for a second.
  const grown = Math.round((process.memoryUsage().rss - before) / 1e6);
  assert.ok(grown < 200, `it grew by ${grown} MB, held up for at most ${Math.round(longest)} ms`);
  assert.ok(longest < 500, `it was held up for ${Math.round(longest)} ms`);

  const small = await drawn(50, 40, 4).png().toBuffer();
  // Decoded, it is more than the sandbox's own folder for temporary files holds.
  const webp = await sharp(large).resize(6_000, 6_000).webp().toBuffer();
  await serverScope(async () => {
    await assert.rejects(pictureAside(Buffer.from("no picture"), fit), /unsupported image format/);
    for (const bytes of [small, webp])
      assert.deepEqual(await pictureAside(bytes, fit), await scaledPicture(bytes, fit));
  });
});
