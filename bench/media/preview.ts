import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import type { ManifestImage } from "../manifest.ts";

// Fontconfig is process-global and may already be initialized by another sharp user.
const renderSvg = promisify(execFile);
const renderer = fileURLToPath(new URL("./render-svg.ts", import.meta.url));
const fonts = fileURLToPath(new URL("./fonts.conf", import.meta.url));

export async function preview(original: Buffer, image: ManifestImage): Promise<Uint8Array> {
  const { width, height } = image;
  if (width !== 500 && !image.url.toLowerCase().endsWith(".svg")) return new Uint8Array(original);
  const input = sharp(original);
  const meta = await input.metadata();
  if (meta.format === "svg") {
    const result = renderSvg(
      process.execPath,
      [renderer, image.id, String(width), String(height)],
      {
        // macOS and Windows would otherwise draw with the system's own fonts.
        env: { ...process.env, FONTCONFIG_FILE: fonts, PANGOCAIRO_BACKEND: "fontconfig" },
        encoding: "buffer",
        maxBuffer: 4 * width * height + 65536,
      },
    );
    const [{ stdout }] = await Promise.all([result, pipeline([original], result.child.stdin!)]);
    return new Uint8Array(stdout);
  }
  if (meta.width === width && meta.height === height) return new Uint8Array(original);
  return new Uint8Array(await input.autoOrient().resize(width, height, { fit: "fill" }).toBuffer());
}
