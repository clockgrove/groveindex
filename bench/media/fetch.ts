/** Fetches the media bench's clips into a cache folder, checking every byte count and sha256. Never committed. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MediaClip } from "./manifest.ts";

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** Fetches each clip once into `dir` as `clip.file`; reuses a cached file whose sha256 matches. Returns `dir`. */
export async function fetchClips(
  clips: readonly MediaClip[],
  dir: string,
  o: { fetch?: typeof fetch } = {},
): Promise<string> {
  const get = o.fetch ?? fetch;
  await mkdir(dir, { recursive: true });
  for (const clip of clips) {
    const path = join(dir, clip.file);
    const cached = await readFile(path).catch(() => undefined);
    if (cached && sha256(cached) === clip.sha256) continue;
    const res = await get(clip.url);
    if (!res.ok) throw new Error(`${clip.id}: ${clip.url} answered ${res.status}`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length !== clip.bytes)
      throw new Error(`${clip.id}: got ${body.length} bytes, the manifest says ${clip.bytes}`);
    if (sha256(body) !== clip.sha256) throw new Error(`${clip.id}: sha256 does not match`);
    await writeFile(path, body);
  }
  return dir;
}
