import sharp from "sharp";
import { flattenRgba } from "./flatten.ts";

/** How a model wants a picture: its size, and how it is scaled to that. */
export interface Fit {
  width: number;
  height: number;
  resample: "nearest" | "bilinear" | "bicubic";
}

/** A small picture, three bytes a pixel. */
export interface Scaled {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Three bytes a pixel of a decoded picture, which has one or two where it is grey. */
function flattened(data: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  if (channels === 3) return data;
  if (channels === 4) return flattenRgba(width, height, data).data;
  const rgba = new Uint8Array(width * height * 4);
  for (let from = 0, to = 0; to < rgba.length; from += channels, to += 4) {
    rgba.fill(data[from]!, to, to + 3);
    rgba[to + 3] = channels === 2 ? data[from + 1]! : 255;
  }
  return flattenRgba(width, height, rgba).data;
}

/**
 * Decodes a picture and scales it to what a model takes. Every format decodes the same way, and one
 * with an alpha channel is flattened onto the fixed background. These steps are part of the model's
 * revision: another way to scale makes other vectors.
 */
export async function scaledPicture(bytes: Uint8Array, fit: Fit): Promise<Scaled> {
  const { data, info } = await sharp(bytes).rotate().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const rgb = flattened(data, width, height, info.channels);
  const scaled = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .affine([fit.width / width, 0, 0, fit.height / height], { interpolator: fit.resample })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: scaled.info.width, height: scaled.info.height, data: scaled.data };
}
