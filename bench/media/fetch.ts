/** Fetches the media bench's clips into a cache folder, checking every byte count and sha256. Never committed. */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MediaClip } from "./manifest.ts";

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** How long one clip's download may take before it fails, by default. */
export const CLIP_TIMEOUT_MS = 5 * 60_000;

import { fetchThrottled } from "../../scripts/fetch-throttled.ts";
export {
  fetchThrottled,
  retryAfterMs,
  THROTTLE_RETRIES,
  type ThrottleOptions,
} from "../../scripts/fetch-throttled.ts";

/**
 * Fetches each clip once into `dir` as `clip.file`, waiting out 429 and 503 (fetchThrottled); reuses a cached file whose sha256 matches,
 * and removes every file the clips do not name, so `dir` holds exactly the manifest's clips. Returns `dir`.
 */
export async function fetchClips(
  clips: readonly MediaClip[],
  dir: string,
  o: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    retries?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<string> {
  const get = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? CLIP_TIMEOUT_MS;
  await mkdir(dir, { recursive: true });
  const named = new Set(clips.map((c) => c.file));
  for (const entry of await readdir(dir))
    if (!named.has(entry)) await rm(join(dir, entry), { recursive: true, force: true });
  for (const clip of clips) {
    const path = join(dir, clip.file);
    const cached = await readFile(path).catch(() => undefined);
    if (cached && sha256(cached) === clip.sha256) continue;
    let body: Uint8Array;
    try {
      const res = await fetchThrottled(get, clip.url, {
        timeoutMs,
        ...(o.retries === undefined ? {} : { retries: o.retries }),
        ...(o.sleep ? { sleep: o.sleep } : {}),
      });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      body = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      const why =
        e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
          ? `no answer within ${timeoutMs} ms`
          : e instanceof Error
            ? e.message
            : String(e);
      throw new Error(`${clip.id}: ${clip.url} ${why}`);
    }
    if (body.length !== clip.bytes)
      throw new Error(`${clip.id}: got ${body.length} bytes, the manifest says ${clip.bytes}`);
    if (sha256(body) !== clip.sha256) throw new Error(`${clip.id}: sha256 does not match`);
    await writeFile(path, body);
  }
  return dir;
}
