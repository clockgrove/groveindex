import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { audioFormat, imageMime, imagePixels, videoFormat } from "../src/hosted/media.ts";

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

describe("audio and video containers", () => {
  it("tells mp3 frames from ADTS AAC and other MPEG layers", () => {
    assert.equal(audioFormat(bytes([0xff, 0xfb, 0x90, 0x64])), "mp3");
    assert.equal(audioFormat(bytes([0xff, 0xf3, 0x48, 0xc4])), "mp3");
    assert.equal(audioFormat(bytes("ID3", [4, 0, 0])), "mp3");
    assert.equal(audioFormat(bytes("RIFF", [0, 0, 0, 0], "WAVE")), "wav");
    assert.equal(audioFormat(bytes("OggS", [0, 2])), "ogg");
    for (const aac of [
      [0xff, 0xf1, 0x50, 0x80],
      [0xff, 0xf9, 0x50, 0x80],
    ]) {
      assert.throws(() => audioFormat(bytes(aac)), /mp3, wav or ogg/);
    }
    // MPEG-1 Layer II, and Layer III with the reserved bitrate index.
    assert.throws(() => audioFormat(bytes([0xff, 0xfd, 0x90, 0x64])), /mp3, wav or ogg/);
    assert.throws(() => audioFormat(bytes([0xff, 0xfb, 0xf0, 0x64])), /mp3, wav or ogg/);
  });

  it("names each container Bedrock lists, QuickTime and MPEG in every opening", () => {
    const iso = (box: string, brand = "") => bytes([0, 0, 0, 0x14], box, brand);
    assert.equal(videoFormat(iso("ftyp", "mp42")), "mp4");
    assert.equal(videoFormat(iso("ftyp", "qt  ")), "mov");
    assert.equal(videoFormat(iso("ftyp", "3gp4")), "3gp");
    for (const atom of ["moov", "mdat", "wide", "free", "skip", "pnot"]) {
      assert.equal(videoFormat(iso(atom)), "mov");
    }
    assert.equal(videoFormat(bytes([0, 0, 1, 0xba, 0x44])), "mpeg");
    assert.equal(videoFormat(bytes([0, 0, 1, 0xb3, 0x14])), "mpeg");
    assert.equal(videoFormat(bytes([0x1a, 0x45, 0xdf, 0xa3], "....webm")), "webm");
    assert.equal(videoFormat(bytes([0x1a, 0x45, 0xdf, 0xa3], "matroska")), "mkv");
    assert.equal(videoFormat(bytes("FLV", [1])), "flv");
    assert.equal(videoFormat(bytes([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])), "wmv");
    assert.throws(() => videoFormat(bytes([0, 0, 1, 0xb5])), /Bedrock accepts/);
    assert.throws(() => videoFormat(bytes("RIFF", [0, 0, 0, 0], "AVI ")), /Bedrock accepts/);
  });
});
