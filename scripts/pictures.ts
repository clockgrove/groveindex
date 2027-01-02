/** Fetches the manifest's images into a cache folder, checking every sha256. Never committed. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import type { Manifest, ManifestImage } from "../bench/manifest.ts";
import { fetchThrottled } from "./fetch-throttled.ts";

export interface ImageSource {
  bytes(image: ManifestImage): Promise<Uint8Array>;
}

/**
 * Names the bench and where to reach its maintainers, as Wikimedia's robot policy asks of every
 * client; a generic agent is answered 429.
 */
export const USER_AGENT =
  "GroveIndex-bench/1 (https://github.com/clockgrove/groveindex; search bench)";

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

async function download(url: string): Promise<Uint8Array> {
  const res = await fetchThrottled(fetch, url, {
    timeoutMs: 300_000,
    headers: { "User-Agent": USER_AGENT },
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Space request starts at least a second apart, without delaying cache hits. */
export function picturePacer(wait: (ms: number) => Promise<unknown> = sleep) {
  let next = 0;
  return async () => {
    const delay = next - Date.now();
    if (delay > 0) await wait(delay);
    next = Date.now() + 1000;
  };
}

/** Fetches each listed image once (a manifest, or any list of manifest images), by id. */
export async function fetchImages(
  library: Pick<Manifest, "images">,
  dir: string,
): Promise<ImageSource> {
  await mkdir(dir, { recursive: true });
  const seen = new Set<string>();
  const pace = picturePacer();
  for (const image of library.images) {
    if (seen.has(image.id)) continue;
    seen.add(image.id);
    const path = join(dir, `${image.id}.bin`);
    const cached = await readFile(path).catch(() => undefined);
    if (cached && sha256(cached) === image.sha256) continue;
    await pace();
    const body = await download(image.url).catch((error) => {
      throw new Error(`${image.id}: ${error.message}`, { cause: error });
    });
    if (sha256(body) !== image.sha256) throw new Error(`${image.id}: sha256 does not match`);
    await writeFile(path, body);
  }
  return {
    async bytes(image) {
      const original = await readFile(join(dir, `${image.id}.bin`));
      // Commons rendered SVGs and wide rasters at 500 px. Small rasters pass through.
      if (image.width !== 500 && !image.url.toLowerCase().endsWith(".svg"))
        return new Uint8Array(original);
      const input = sharp(original);
      const meta = await input.metadata();
      if (meta.format !== "svg" && meta.width === image.width && meta.height === image.height)
        return new Uint8Array(original);
      return new Uint8Array(
        await input.autoOrient().resize(image.width, image.height, { fit: "fill" }).toBuffer(),
      );
    },
  };
}
