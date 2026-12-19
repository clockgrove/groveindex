import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

function digest(file: PinnedDownload, bytes: Uint8Array): { actual: string; expected: string } {
  const algorithm = file.sha512 === undefined ? "sha256" : "sha512";
  return {
    actual: createHash(algorithm).update(bytes).digest("hex"),
    expected: (algorithm === "sha512" ? file.sha512 : file.sha256) ?? "",
  };
}

/** GroveIndex's default downloader: verifies the pinned hash, falls back across `urls`, skips a present file. */
export function pinnedDownload(
  modelsDir: string,
  options: { fetch?: typeof fetch } = {},
): Download {
  const doFetch = options.fetch ?? fetch;
  return async (file) => {
    const target = join(modelsDir, file.path);
    try {
      const present = digest(file, await readFile(target));
      if (present.actual === present.expected) return target;
    } catch {
      // not there yet
    }
    for (const url of file.urls) {
      let bytes: Buffer;
      try {
        const res = await doFetch(url);
        if (!res.ok) continue;
        bytes = Buffer.from(await res.arrayBuffer());
      } catch {
        continue;
      }
      const { actual, expected } = digest(file, bytes);
      if (actual !== expected) {
        throw new GroveIndexError(
          "hash_mismatch",
          `${file.path} from ${url} does not match its pinned hash (expected ${expected}, got ${actual}).`,
          { details: { path: file.path, url, expected, actual } },
        );
      }
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.${process.pid}.${Date.now()}.part`;
      try {
        await writeFile(temp, bytes);
        await rename(temp, target);
      } catch (cause) {
        await rm(temp, { force: true });
        throw cause;
      }
      return target;
    }
    throw new GroveIndexError("download_failed", `Could not download ${file.path} from any host.`, {
      details: { path: file.path, urls: file.urls },
    });
  };
}
