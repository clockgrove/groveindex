import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { imageMime, imagePixels, mediaSeconds } from "../src/hosted/media.ts";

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

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n: number) => u32(n).reverse();
const box = (type: string, ...body: (number[] | string)[]) => {
  const inner = bytes(...body);
  return bytes(u32(8 + inner.length), type, [...inner]);
};
const wav = (dataSize: number, present: number) =>
  bytes(
    "RIFF",
    le32(36 + dataSize),
    "WAVE",
    "fmt ",
    le32(16),
    [1, 0, 1, 0],
    le32(48000),
    le32(96000),
    [2, 0, 16, 0],
    "data",
    le32(dataSize),
    new Array(present).fill(0),
  );
const mvhd0 = box(
  "mvhd",
  [0, 0, 0, 0],
  u32(0),
  u32(0),
  u32(1000),
  u32(12500),
  new Array(80).fill(0),
);
const mvhd1 = box(
  "mvhd",
  [1, 0, 0, 0],
  new Array(16).fill(0),
  u32(600),
  [0, 0, 0, 0],
  u32(6000),
  new Array(80).fill(0),
);
const FTYP = box("ftyp", "isom", u32(0));

describe("media length", () => {
  it("reads a WAV's data size over its byte rate", () => {
    assert.equal(mediaSeconds(wav(48000, 48000)), 0.5);
    assert.equal(mediaSeconds(wav(96000, 10)), 1);
    assert.equal(mediaSeconds(wav(0xffffffff, 10)), undefined);
  });

  it("reads an MP4's movie header, wherever the moov sits", () => {
    assert.equal(mediaSeconds(bytes([...FTYP], [...box("moov", [...mvhd0])])), 12.5);
    assert.equal(mediaSeconds(bytes([...FTYP], [...box("moov", [...mvhd1])])), 10);
    assert.equal(
      mediaSeconds(bytes([...FTYP], [...box("mdat", "abcdefgh")], [...box("moov", [...mvhd0])])),
      12.5,
    );
  });

  it("measures nothing it cannot read", () => {
    assert.equal(mediaSeconds(new Uint8Array()), undefined);
    assert.equal(mediaSeconds(bytes("not a media file at all")), undefined);
    const whole = bytes([...FTYP], [...box("moov", [...mvhd0])]);
    assert.equal(mediaSeconds(whole.subarray(0, whole.length - 10)), undefined);
    assert.equal(mediaSeconds(bytes([...FTYP], [...box("moov")])), undefined);
    assert.equal(mediaSeconds(wav(48000, 0).subarray(0, 30)), undefined);
  });

  it("leaves a fragmented MP4, whose movie header says 0, unmeasured", () => {
    const fragmented = box(
      "mvhd",
      [0, 0, 0, 0],
      u32(0),
      u32(0),
      u32(1000),
      u32(0),
      new Array(80).fill(0),
    );
    assert.equal(mediaSeconds(bytes([...FTYP], [...box("moov", [...fragmented])])), undefined);
  });
});
