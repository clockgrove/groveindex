import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { imageMime, imagePixels } from "../src/hosted/media.ts";

const bytes = (...parts: (number[] | string)[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)),
  );

const PNG = bytes(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13],
  "IHDR",
  [0, 0, 0x01, 0x00, 0, 0, 0x00, 0x80],
);
const GIF = bytes("GIF89a", [0x40, 0x01, 0xc8, 0x00]);
// SOI, an APP0 segment of length 4, then SOF0 with height 0x0100 and width 0x0200.
const JPEG = bytes([
  0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x01, 0x00, 0x02, 0x00,
]);
const WEBP = bytes(
  "RIFF",
  [0, 0, 0, 0],
  "WEBP",
  "VP8X",
  [10, 0, 0, 0, 0, 0, 0, 0],
  [99, 0, 0, 49, 0, 0],
);

describe("image headers", () => {
  it("names the type and reads width times height", () => {
    assert.equal(imageMime(PNG), "image/png");
    assert.equal(imagePixels(PNG), 256 * 128);
    assert.equal(imageMime(GIF), "image/gif");
    assert.equal(imagePixels(GIF), 320 * 200);
    assert.equal(imageMime(JPEG), "image/jpeg");
    assert.equal(imagePixels(JPEG), 512 * 256);
    assert.equal(imageMime(WEBP), "image/webp");
    assert.equal(imagePixels(WEBP), 100 * 50);
  });

  it("refuses a near-signature and measures nothing it cannot read", () => {
    assert.throws(() => imageMime(bytes([0x89, 0x50, 0, 0])), /png, jpeg, webp or gif/);
    assert.throws(() => imageMime(bytes([0x47, 0x49, 0, 0])), /png, jpeg, webp or gif/);
    assert.equal(imagePixels(bytes([0x89, 0x50, 0x4e, 0x47])), undefined);
    assert.equal(imagePixels(new Uint8Array()), undefined);
  });
});
