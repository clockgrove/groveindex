import assert from "node:assert/strict";
import { it } from "node:test";
import {
  audioFormat,
  audioMime,
  imageMime,
  imagePixels,
  mediaSeconds,
  videoMime,
} from "../../src/hosted/media.ts";
import { priceOf } from "../../src/hosted/prices.ts";
import { spokenWav } from "../helpers/wav.ts";

const bytes = (...parts: (number[] | string)[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)),
  );
const PNG = bytes(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13],
  "IHDR",
  [0, 0, 0x01, 0x00, 0, 0, 0x00, 0x80],
);
const iso = (brand: string) => bytes([0, 0, 0, 0x14], "ftyp", brand, [0, 0, 0, 0]);

it("names media as each service does, and refuses a type it does not take before sending", () => {
  const wav = spokenWav("lantern");
  assert.equal(imageMime(PNG), "image/png");
  assert.deepEqual([audioMime(wav), audioFormat(wav)], ["audio/wav", "wav"]);
  assert.equal(videoMime(iso("mp42")), "video/mp4");
  assert.equal(audioMime(iso("mp42")), "audio/mp4", "sound in an MP4 that does not say so");
  for (const refused of [
    () => imageMime(iso("heic")),
    () => imageMime(wav),
    () => audioFormat(iso("M4A ")),
    () => videoMime(PNG),
    () => audioMime(new Uint8Array()),
  ])
    assert.throws(refused, { code: "unsupported_media" });
});

it("measures from the header, and prices what it cannot measure as unknown, never as free", () => {
  assert.equal(imagePixels(PNG), 256 * 128);
  const wav = spokenWav("lantern");
  assert.ok((mediaSeconds(wav) ?? 0) > 0);
  assert.equal(imagePixels(iso("avif")), undefined);
  assert.equal(mediaSeconds(iso("mp42")), undefined);
  const row = { route: "r", vendor: "v", model: "m", source: "s" };
  const rows = [
    { ...row, input: "image", unit: "1M pixels", usd: 1 },
    { ...row, input: "video", unit: "video second", usd: 1 },
  ] as never;
  const none = { texts: 0, images: 0, audio: 0, video: 0 };
  assert.equal(priceOf({ ...none, images: 1 }, rows), "unknown");
  assert.equal(priceOf({ ...none, video: 1 }, rows), "unknown");
});
