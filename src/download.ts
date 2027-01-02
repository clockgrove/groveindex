import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  cleanup,
  cleanupInstalled,
  discard,
  downloadPrefix,
  receive,
  withDownloadLock,
} from "./resume.ts";
import { GroveIndexError } from "./errors.ts";

/** One file setup downloads, pinned to a version and a sha256 or sha512. */
export interface PinnedDownload {
  /** Where the file is fetched from, tried in order when a host fails; a hash mismatch stops. */
  urls: string[];
  /** The version the hash pins (a release, a commit); never empty. */
  version: string;
  /** The file's sha256, 64 lower-case hex. Exactly one of `sha256` and `sha512` is given. */
  sha256?: string;
  /** The file's sha512, 128 lower-case hex. Exactly one of `sha256` and `sha512` is given. */
  sha512?: string;
  /** Where it lands, `/`-separated, relative to the models folder. */
  path: string;
}

/** Fetches one pinned file and returns where it landed. */
export type Download = (file: PinnedDownload) => Promise<string>;

function algorithm(file: PinnedDownload) {
  return file.sha512 === undefined ? "sha256" : "sha512";
}

// Hashes stream: a model file can pass 2 GiB, more than one hash update or one Buffer takes.
export async function digestFile(path: string, algorithm = "sha256") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function installed(file: PinnedDownload, target: string) {
  return (
    (await digestFile(target, algorithm(file)).catch(() => null)) === (file.sha512 ?? file.sha256)
  );
}

async function fetchPinned(file: PinnedDownload, target: string, request: typeof fetch) {
  const expected = file.sha512 ?? file.sha256;
  await mkdir(dirname(target), { recursive: true });
  const temp = await downloadPrefix(target);
  for (const url of file.urls) {
    for (;;) {
      const hash = createHash(algorithm(file));
      const transfer = await receive(url, temp, { request, hash }).catch(() => undefined);
      if (!transfer) break;
      const actual = transfer.resumed
        ? await digestFile(temp, algorithm(file))
        : hash.digest("hex");
      if (actual === expected) return rename(temp, target);
      await discard(temp);
      if (transfer.resumed) continue;
      throw new GroveIndexError(
        "hash_mismatch",
        `${file.path} from ${url} does not match its pinned hash (expected ${expected}, got ${actual}).`,
        { details: { path: file.path, url, expected, actual } },
      );
    }
  }
  throw new GroveIndexError("download_failed", `Could not download ${file.path} from any host.`, {
    details: { path: file.path, urls: file.urls },
  });
}

/** GroveIndex's default downloader: verifies the pinned hash, falls back across `urls`, skips a present file. */
export function pinnedDownload(
  modelsDir: string,
  options: { fetch?: typeof fetch } = {},
): Download {
  const doFetch = options.fetch ?? fetch;
  return async (file) => {
    const target = join(modelsDir, file.path);
    if (await installed(file, target)) {
      await cleanupInstalled(modelsDir, target);
      return target;
    }
    return withDownloadLock(modelsDir, target, async () => {
      if (!(await installed(file, target))) await fetchPinned(file, target, doFetch);
      await cleanup(target);
      return target;
    });
  };
}
