/** Fetches the manifest's images into a cache folder, checking every sha256. Never committed. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Manifest, ManifestImage } from "./manifest.ts";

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
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Fetches each listed image once (a manifest, or any list of manifest images), by id. */
export async function fetchImages(
  library: Pick<Manifest, "images">,
  dir: string,
): Promise<ImageSource> {
  await mkdir(dir, { recursive: true });
  const seen = new Set<string>();
  for (const image of library.images) {
    if (seen.has(image.id)) continue;
    seen.add(image.id);
    const path = join(dir, `${image.id}.bin`);
    const cached = await readFile(path).catch(() => undefined);
    if (cached && sha256(cached) === image.sha256) continue;
    const body = await download(image.url);
    if (sha256(body) !== image.sha256) throw new Error(`${image.id}: sha256 does not match`);
    await writeFile(path, body);
  }
  return {
    bytes: async (image) => new Uint8Array(await readFile(join(dir, `${image.id}.bin`))),
  };
}
