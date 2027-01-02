import { buffer } from "node:stream/consumers";
import sharp from "sharp";

const [id, width, height] = process.argv.slice(2);
// The Malayalam chart has fixed label boxes. At the source size Noto Sans overlaps the lines.
const svg = id === "cm-b3b7b40ac0" ? { stylesheet: "text { font-size: 12px !important; }" } : {};
const png = await sharp(await buffer(process.stdin), { svg })
  .resize(Number(width), Number(height), { fit: "fill" })
  .png()
  .toBuffer();
process.stdout.write(png);
