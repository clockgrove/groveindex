/** LanceDB's caches, which every store of this process shares. */
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "../errors.ts";
import { defaultCacheLimit } from "../memory.ts";

let limitSetting: number | undefined;
let shared: { limit: number; lancedb: typeof Lance; session: Lance.Session } | undefined;

/** Sets the bytes LanceDB's caches may hold in this process, shared by every store opened after; undefined restores the default (defaultCacheLimit()). */
export function setCacheLimit(bytes: number | undefined): void {
  checkCacheLimit(bytes);
  limitSetting = bytes;
}

export function checkCacheLimit(bytes: number | undefined): void {
  if (bytes !== undefined && !(Number.isSafeInteger(bytes) && bytes > 0))
    throw new GroveIndexError(
      "invalid_input",
      "The cache limit must be a positive whole number of bytes.",
      {
        details: { bytes },
      },
    );
}

/** The limit in force now. */
export const cacheLimit = (): number => limitSetting ?? defaultCacheLimit();

/** The part of the cache limit that is for indexes. */
export const indexCacheLimit = (limit = cacheLimit()): number => Math.floor((limit * 3) / 4);

/**
 * What LanceDB's caches may hold. What they hold now is not told: LanceDB adds up every entry for
 * that, with the whole server waiting, which took over a second once they were gigabytes.
 */
export const cacheLimits = () => ({
  index: indexCacheLimit(),
  metadata: cacheLimit() - indexCacheLimit(),
});

/** One session for the process: three quarters of the limit for the index cache, the rest for metadata. */
export function sharedSession(lancedb: typeof Lance): Lance.Session {
  const limit = cacheLimit();
  if (shared?.limit !== limit || shared.lancedb !== lancedb) {
    const index = indexCacheLimit(limit);
    shared = {
      limit,
      lancedb,
      session: new lancedb.Session(BigInt(index), BigInt(limit - index)),
    };
  }
  return shared.session;
}

/** Lets go of what the caches hold: the next store that opens a table begins new ones. */
export function dropSession(): void {
  shared = undefined;
}
