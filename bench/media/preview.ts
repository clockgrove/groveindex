import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import type { ManifestImage } from "../manifest.ts";

// Keep SVG text independent of fontconfig and the fonts installed on the runner.
const fontFiles = [
  "@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf",
  "@expo-google-fonts/noto-sans-arabic/400Regular/NotoSansArabic_400Regular.ttf",
  "@expo-google-fonts/noto-sans-malayalam/400Regular/NotoSansMalayalam_400Regular.ttf",
  "@expo-google-fonts/noto-sans-telugu/400Regular/NotoSansTelugu_400Regular.ttf",
].map((file) => fileURLToPath(import.meta.resolve(file)));

export async function preview(original: Buffer, image: ManifestImage): Promise<Uint8Array> {
  const { width, height } = image;
  if (width !== 500 && !image.url.toLowerCase().endsWith(".svg")) return new Uint8Array(original);
  const input = sharp(original);
  const meta = await input.metadata();
  if (meta.format === "svg") {
    const rendered = new Resvg(original, {
      font: {
        loadSystemFonts: false,
        fontFiles,
        defaultFontFamily: "Noto Sans",
        sansSerifFamily: "Noto Sans",
      },
      fitTo: { mode: "width", value: width },
    }).render();
    const png = rendered.asPng();
    if (rendered.width === width && rendered.height === height) return new Uint8Array(png);
    return new Uint8Array(await sharp(png).resize(width, height, { fit: "fill" }).toBuffer());
  }
  if (meta.width === width && meta.height === height) return new Uint8Array(original);
  return new Uint8Array(await input.autoOrient().resize(width, height, { fit: "fill" }).toBuffer());
}
