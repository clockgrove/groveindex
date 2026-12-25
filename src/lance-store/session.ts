/** LanceDB's caches, which every store of this process shares. */
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "../errors.ts";
import { defaultCacheLimit } from "../memory.ts";

let limitSetting: number | undefined;
let shared: { limit: number; lancedb: typeof Lance; session: Lance.Session } | undefined;

/** Sets the bytes LanceDB's caches may hold in this process, shared by every store opened after; undefined restores the default (defaultCacheLimit()). */
export function setCacheLimit(bytes: number | undefined): void {
  if (bytes !== undefined && !(Number.isSafeInteger(bytes) && bytes > 0))
    throw new GroveIndexError(
      "invalid_input",
      "The cache limit must be a positive whole number of bytes.",
      {
        details: { bytes },
      },
    );
  limitSetting = bytes;
}

/** The limit in force now. */
export const cacheLimit = (): number => limitSetting ?? defaultCacheLimit();

/** The part of the cache limit that is for indexes. */
export const indexCacheLimit = (limit = cacheLimit()): number => Math.floor((limit * 3) / 4);

/** What LanceDB's caches may hold, and hold now. */
export const cacheUse = () => ({
  index: indexCacheLimit(),
  metadata: cacheLimit() - indexCacheLimit(),
  used: Number(shared?.session.sizeBytes() ?? 0),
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
