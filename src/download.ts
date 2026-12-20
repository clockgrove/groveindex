import { createHash, type Hash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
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

// Hashes stream: a model file can pass 2 GiB, more than one hash update or one Buffer takes.
function hasher(file: PinnedDownload): { hash: Hash; expected: string } {
  const algorithm = file.sha512 === undefined ? "sha256" : "sha512";
  return {
    hash: createHash(algorithm),
    expected: (algorithm === "sha512" ? file.sha512 : file.sha256) ?? "",
  };
}

async function presentMatches(file: PinnedDownload, path: string): Promise<boolean> {
  const { hash, expected } = hasher(file);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex") === expected;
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
      if (await presentMatches(file, target)) return target;
    } catch {
      // not there yet
    }
    for (const url of file.urls) {
      let res: Response;
      try {
        res = await doFetch(url);
      } catch {
        continue;
      }
      if (!res.ok || res.body === null) continue;
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.${process.pid}.${Date.now()}.part`;
      const { hash, expected } = hasher(file);
      try {
        await pipeline(
          Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>),
          new Transform({
            transform(chunk: Buffer, _encoding, done) {
              hash.update(chunk);
              done(null, chunk);
            },
          }),
          createWriteStream(temp),
        );
      } catch {
        // A host that fails mid-transfer is skipped like one that fails to answer.
        await rm(temp, { force: true });
        continue;
      }
      const actual = hash.digest("hex");
      if (actual !== expected) {
        await rm(temp, { force: true });
        throw new GroveIndexError(
          "hash_mismatch",
          `${file.path} from ${url} does not match its pinned hash (expected ${expected}, got ${actual}).`,
          { details: { path: file.path, url, expected, actual } },
        );
      }
      try {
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
