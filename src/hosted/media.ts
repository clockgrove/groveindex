import { GroveIndexError } from "../errors.ts";

/** The MIME type of PNG, JPEG, GIF or WebP bytes, read from their signature; anything else is `invalid_input`. */
export function imageMime(bytes: Uint8Array): string {
  const at = (i: number) => bytes[i];
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "image/png";
  if (at(0) === 0xff && at(1) === 0xd8) return "image/jpeg";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return "image/gif";
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57) {
    return "image/webp";
  }
  throw new GroveIndexError("invalid_input", "image must be png, jpeg, webp or gif");
}

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, to));

/** The MIME type of WAV, MP3, AAC, FLAC, Ogg or MP4-audio bytes, read from their signature; anything else is `unsupported_media`. */
export function audioMime(bytes: Uint8Array): string {
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(bytes, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(bytes, 4, 8) === "ftyp") return "audio/mp4";
  if (ascii(bytes, 0, 3) === "ID3") return "audio/mpeg";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "audio/aac";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return "audio/mpeg";
  throw new GroveIndexError("unsupported_media", "audio must be wav, mp3, aac, flac, ogg or m4a");
}

/** The MIME type of MP4, QuickTime or WebM bytes, read from their signature; anything else is `unsupported_media`. */
export function videoMime(bytes: Uint8Array): string {
  if (ascii(bytes, 4, 8) === "ftyp") {
    return ascii(bytes, 8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "video/webm";
  }
  throw new GroveIndexError("unsupported_media", "video must be mp4, quicktime or webm");
}

/** Width times height from a PNG, JPEG, GIF or WebP header; undefined when the header does not say. */
export function imagePixels(bytes: Uint8Array): number | undefined {
  let mime: string;
  try {
    mime = imageMime(bytes);
  } catch {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (end: number) => end <= bytes.length;
  const area = (w: number, h: number) => (w > 0 && h > 0 ? w * h : undefined);
  if (mime === "image/png") {
    return has(24) ? area(view.getUint32(16), view.getUint32(20)) : undefined;
  }
  if (mime === "image/gif") {
    return has(10) ? area(view.getUint16(6, true), view.getUint16(8, true)) : undefined;
  }
  if (mime === "image/webp") {
    if (!has(30)) return undefined;
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8 ")
      return area(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    if (chunk === "VP8L") {
      const b = view.getUint32(21, true);
      return area((b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") {
      const w =
        (bytes[24] as number) | ((bytes[25] as number) << 8) | ((bytes[26] as number) << 16);
      const h =
        (bytes[27] as number) | ((bytes[28] as number) << 8) | ((bytes[29] as number) << 16);
      return area(w + 1, h + 1);
    }
    return undefined;
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  let i = 2;
  while (has(i + 4)) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1] as number;
    if (marker === 0xff) {
      i++;
      continue;
    }
    const length = view.getUint16(i + 2);
    const sof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) return has(i + 9) ? area(view.getUint16(i + 7), view.getUint16(i + 5)) : undefined;
    i += 2 + length;
  }
  return undefined;
}
